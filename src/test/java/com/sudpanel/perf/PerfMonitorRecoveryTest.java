package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;
import static com.sudpanel.perf.PerfMonitorRecordsTest.await;
import static com.sudpanel.perf.PerfMonitorRecordsTest.sample;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.adb.Device;
import com.sudpanel.web.GlobalExceptionHandler;
import com.sudpanel.web.PerfMonitorController;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.ZipInputStream;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class PerfMonitorRecoveryTest {
    @TempDir Path dir;
    JdbcTemplate jdbc;
    PerfMonitorRecords records;
    PerfMonitorService service;
    AdbClient adb;
    PerfMonitorCollector collector;
    PerfMonitorCollector.Reader reader;
    CalibrationService calibration;
    final ObjectMapper json=new ObjectMapper();

    @BeforeEach void setup(){
        jdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("recovery.db")));
        records=new PerfMonitorRecords(jdbc,json);
        adb=mock(AdbClient.class);collector=mock(PerfMonitorCollector.class);reader=mock(PerfMonitorCollector.Reader.class);calibration=mock(CalibrationService.class);
        when(adb.devices()).thenReturn(List.of(new Device<>("fixture","device","fixture")));
        when(adb.getState("fixture")).thenReturn("device");
        when(collector.open("fixture","com.fixture.game")).thenReturn(reader);
        when(reader.read()).thenAnswer(call->new PerfMonitorCollector.Reading(42,sample(42,System.currentTimeMillis())));
        service=new PerfMonitorService(adb,collector,calibration,records);
    }
    @AfterEach void close(){service.close();}

    String seed(int count){
        String id=UUID.randomUUID().toString();
        records.openAuto(id,UUID.randomUUID().toString(),"fixture","com.fixture.game",250,"2026-11-04T01:00:00Z");
        records.checkpoint(progress(id,1,0,count));return id;
    }
    PerfMonitorRecords.AutoProgress progress(String id,long revision,int from,int to){
        var points=new ArrayList<PerfLiveSamples.Entry>();
        for(int i=from;i<to;i++)points.add(new PerfLiveSamples.Entry(i+1,sample(42,1_794_000_000_000L+i*250L).timed(i*250L,i==0?null:250L)));
        return new PerfMonitorRecords.AutoProgress(id,revision,from,to,points,Instant.now().toString(),to*250L,"RUNNING","fixture");
    }

    @Test void incrementalCheckpointsSurviveOverlapRejectGapsAndRollbackFailures(){
        String id=seed(2);
        records.checkpoint(progress(id,3,0,4)); // A later copy may include already persisted points.
        records.checkpoint(progress(id,2,0,3)); // Delayed older writer cannot roll back header or rows.
        assertThat(records.archive(id).samples()).hasSize(4);
        jdbc.execute("CREATE TRIGGER reject_fifth BEFORE INSERT ON perf_monitor_record_sample WHEN NEW.seq=5 BEGIN SELECT RAISE(ABORT,'disk fixture');END");
        assertThatThrownBy(()->records.checkpoint(progress(id,4,4,6))).isInstanceOf(RuntimeException.class);
        assertThat(records.get(id).sampleCount()).isEqualTo(4);
        assertThat(records.revision(id)).isEqualTo(3);
        assertThat(records.archive(id).samples()).hasSize(4);
        assertThatThrownBy(()->records.checkpoint(progress(id,5,5,6))).hasMessageContaining("不连续");
    }

    @Test void restartRestoresMoreThanOneWindowWithoutPhoneAccessAndExplicitResumeAppends() throws Exception {
        String id=seed(611);service.close();clearInvocations(adb,collector,reader);
        service=new PerfMonitorService(adb,collector,calibration,records);
        var restored=service.snapshot();
        assertThat(restored.status()).isEqualTo(PerfMonitorService.Status.STOPPED);
        assertThat(restored.recovered()).isTrue();assertThat(restored.message()).contains("未正常结束");
        assertThat(restored.autoRecordId()).isEqualTo(id);assertThat(restored.recordSampleCount()).isEqualTo(611);
        assertThat(restored.persistedSampleCount()).isEqualTo(611);assertThat(restored.liveSampling().samples()).hasSize(300);
        assertThat(service.hasExecutionOwner()).isFalse();verifyNoInteractions(adb,collector,reader);
        service.resume(restored.sessionId());await(()->service.snapshot().recordSampleCount()>611);
        service.stop(restored.sessionId());await(()->!service.hasExecutionOwner());
        var full=records.archive(id);
        assertThat(full.samples()).hasSize(service.snapshot().recordSampleCount());
        assertThat(full.samples().get(611).index()).isEqualTo(612);
        assertThat(full.samples().get(611).sample().quality().offsetMs()).isGreaterThan(full.samples().get(610).sample().quality().offsetMs());
        assertThat(full.samples().get(611).sample().quality().intervalMs()).isNull();
        assertThat(records.get(id).captureState()).isEqualTo("STOPPED");
    }

    @Test void autosaveDuringRunAndFinalStopPersistEveryPointBeforeRelease() throws Exception {
        var state=service.start("fixture","com.fixture.game",250L);
        await(()->service.snapshot().persistedSampleCount()>=4);
        assertThat(service.hasExecutionOwner()).isTrue();
        assertThat(records.get(state.autoRecordId()).sampleCount()).isGreaterThanOrEqualTo(4);
        service.stop(state.sessionId());await(()->!service.hasExecutionOwner());
        assertThat(service.snapshot().persistedSampleCount()).isEqualTo(service.snapshot().recordSampleCount());
        assertThat(records.archive(state.autoRecordId()).samples()).isEqualTo(service.currentArchive(state.sessionId()).samples());
        var old=records.get(state.autoRecordId());
        service.start("fixture","com.fixture.game",250L);
        assertThat(records.get(old.id()).sampleCount()).isEqualTo(old.sampleCount());
        assertThat(service.snapshot().autoRecordId()).isNotEqualTo(old.id());
    }

    @Test void initialOpenFailureAndUnexpectedInterruptionRetryWithoutReplacingSession() throws Exception {
        AtomicInteger openings=new AtomicInteger(),reads=new AtomicInteger();
        when(collector.open(anyString(),anyString())).thenAnswer(call->{if(openings.incrementAndGet()==1)throw new IllegalStateException("temporary transport failure");return reader;});
        when(reader.read()).thenAnswer(call->{if(reads.incrementAndGet()==1)Thread.currentThread().interrupt();return new PerfMonitorCollector.Reading(42,sample(42,System.currentTimeMillis()));});
        var started=service.start("fixture","com.fixture.game",250L);
        await(()->service.snapshot().recordSampleCount()>=3);
        assertThat(openings.get()).isGreaterThanOrEqualTo(3);
        assertThat(service.snapshot().sessionId()).isEqualTo(started.sessionId());
        assertThat(service.hasExecutionOwner()).isTrue();
        service.stop(started.sessionId());await(()->!service.hasExecutionOwner());
        assertThat(records.archive(started.autoRecordId()).samples()).hasSize(service.snapshot().recordSampleCount());
    }

    @Test void deviceReadFailureKeepsPreviousPointsAndResumesWithoutFalseZeros() throws Exception {
        AtomicInteger reads=new AtomicInteger();
        when(reader.read()).thenAnswer(call->{if(reads.incrementAndGet()==2)throw new IllegalStateException("disconnected");return new PerfMonitorCollector.Reading(42,sample(42,System.currentTimeMillis()));});
        when(adb.getState("fixture")).thenReturn("offline");
        var started=service.start("fixture","com.fixture.game",250L);
        await(()->service.snapshot().status()==PerfMonitorService.Status.WAIT_DEVICE);
        assertThat(service.snapshot().recordSampleCount()).isEqualTo(1);
        await(()->service.snapshot().recordSampleCount()>=2);
        service.stop(started.sessionId());await(()->!service.hasExecutionOwner());
        assertThat(records.archive(started.autoRecordId()).samples()).hasSize(service.snapshot().recordSampleCount());
        assertThat(service.snapshot().sessionId()).isEqualTo(started.sessionId());
    }

    @Test void diskWriteFailureRetainsExportableMemoryAndReportsUnsavedCount() throws Exception {
        jdbc.execute("CREATE TRIGGER disk_full BEFORE INSERT ON perf_monitor_record_sample BEGIN SELECT RAISE(ABORT,'disk full fixture');END");
        var started=service.start("fixture","com.fixture.game",250L);
        await(()->!service.hasExecutionOwner());
        assertThat(service.snapshot().status()).isEqualTo(PerfMonitorService.Status.ERROR);
        assertThat(service.snapshot().message()).contains("自动保存未完成");
        assertThat(service.snapshot().recordSampleCount()).isPositive();
        assertThat(service.snapshot().persistedSampleCount()).isZero();
        assertThat(records.get(started.autoRecordId()).sampleCount()).isZero();
        assertThat(new String(PerfMonitorExport.csv(service.currentArchive(started.sessionId())),StandardCharsets.UTF_8).lines().count()).isEqualTo(service.snapshot().recordSampleCount()+1L);
        jdbc.execute("DROP TRIGGER disk_full");
        service.resume(started.sessionId());await(()->service.snapshot().recordSampleCount()>1);
        service.stop(started.sessionId());await(()->!service.hasExecutionOwner());
        assertThat(records.get(started.autoRecordId()).sampleCount()).isEqualTo(service.snapshot().recordSampleCount());
    }

    @Test void completeExportsContainAllPagesAndMetadataAndRespectLoopback() throws Exception {
        String id=seed(611);service.close();service=new PerfMonitorService(adb,collector,calibration,records);
        var mvc=MockMvcBuilders.standaloneSetup(new PerfMonitorController(service)).setControllerAdvice(new GlobalExceptionHandler()).build();
        var csv=mvc.perform(get("/api/monitor/records/"+id+"/export")).andExpect(status().isOk()).andExpect(header().string("Cache-Control","no-store"))
                .andExpect(header().string("Content-Disposition","attachment; filename=\"SudPanel-monitor-"+id+".csv\"")).andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(csv).startsWith("\ufeff序号,");assertThat(csv.lines()).hasSize(612);
        assertThat(csv.lines().skip(1).findFirst().orElseThrow().split(",",-1)[7]).isEmpty(); // Missing CPU remains blank.
        assertThat(csv.lines().reduce((a,b)->b).orElseThrow()).startsWith("\"611\"");
        var current=mvc.perform(get("/api/monitor/"+service.snapshot().sessionId()+"/export")).andExpect(status().isOk()).andReturn().getResponse().getContentAsByteArray();
        assertThat(current).isEqualTo(csv.getBytes(StandardCharsets.UTF_8));
        byte[] zipped=mvc.perform(get("/api/monitor/records/"+id+"/export?format=zip")).andExpect(status().isOk()).andReturn().getResponse().getContentAsByteArray();
        Map<String,byte[]> files=new HashMap<>();try(var zip=new ZipInputStream(new ByteArrayInputStream(zipped))){for(var item=zip.getNextEntry();item!=null;item=zip.getNextEntry())files.put(item.getName(),zip.readAllBytes());}
        assertThat(files.keySet()).containsExactlyInAnyOrder("samples.csv","metadata.json","README.txt");
        assertThat(files.get("samples.csv")).isEqualTo(current);
        var metadata=json.readTree(files.get("metadata.json"));assertThat(metadata.path("sampleCount").asInt()).isEqualTo(611);assertThat(metadata.path("record").path("sampleCount").asInt()).isEqualTo(611);
        mvc.perform(get("/api/monitor/records/"+id+"/export").with(r->{r.setRemoteAddr("192.0.2.7");return r;})).andExpect(status().isForbidden());
        mvc.perform(get("/api/monitor/records/"+id+"/export?format=html")).andExpect(status().isOk()).andExpect(content().contentTypeCompatibleWith("text/html"));
        mvc.perform(get("/api/monitor/records/"+id+"/export?format=unsupported")).andExpect(status().isBadRequest());
        jdbc.update("DELETE FROM perf_monitor_record_sample WHERE record_id=? AND seq=301",id);
        mvc.perform(get("/api/monitor/records/"+id+"/export")).andExpect(status().isBadRequest()).andExpect(header().doesNotExist("Content-Disposition")).andExpect(jsonPath("$.message").value("监测样本不完整"));
        verify(adb,never()).tap(anyString(),anyInt(),anyInt());verify(adb,never()).startApp(anyString(),anyString());
    }

    @Test void currentAutomaticRecordCannotBeDeletedWhileOwnedAndClearRetainsCompleteOldFragment() throws Exception {
        var started=service.start("fixture","com.fixture.game",250L);await(()->service.snapshot().recordSampleCount()>0);
        assertThatThrownBy(()->service.deleteRecord(started.autoRecordId())).hasMessageContaining("正在采集");
        service.clear(started.sessionId());
        assertThat(records.get(started.autoRecordId()).captureState()).isEqualTo("STOPPED");
        assertThat(records.get(started.autoRecordId()).sampleCount()).isPositive();
        assertThat(service.snapshot().autoRecordId()).isNotEqualTo(started.autoRecordId());
    }

    @Test void corruptRecoveryPreservesHistoryAndNeverStartsDeviceWork(){
        String id=seed(5);jdbc.update("UPDATE perf_monitor_record_sample SET sample_json='null' WHERE record_id=? AND seq=3",id);
        service.close();clearInvocations(adb,collector,reader);service=new PerfMonitorService(adb,collector,calibration,records);
        assertThat(service.snapshot().status()).isEqualTo(PerfMonitorService.Status.IDLE);
        assertThat(service.snapshot().message()).contains("恢复失败");assertThat(records.get(id).sampleCount()).isEqualTo(5);
        verifyNoInteractions(adb,collector,reader);
    }

    @Test void fullCapacityCsvRetainsLastPointAndNormalizesCpu() throws Exception {
        String id=seed(PerfMonitorService.RECORD_CAPACITY);
        var node=json.valueToTree(sample(42,1_794_000_000_000L));
        ((com.fasterxml.jackson.databind.node.ObjectNode)node).put("cpuPercent",160.0);
        jdbc.update("UPDATE perf_monitor_record_sample SET sample_json=? WHERE record_id=? AND seq=1",json.writeValueAsString(node),id);
        long started=System.nanoTime();
        byte[] bytes=PerfMonitorExport.csv(records.archive(id));
        String csv=new String(bytes,StandardCharsets.UTF_8);
        assertThat(csv.lines().count()).isEqualTo(120001);
        String[] first=csv.lines().skip(1).findFirst().orElseThrow().split(",",-1);
        assertThat(first[7]).isEqualTo("\"160.0\"");assertThat(first[8]).isEqualTo("\"20.0\"");
        assertThat(csv.lines().reduce((a,b)->b).orElseThrow()).startsWith("\"120000\"");
        System.out.printf("Monitor complete CSV: points=120000 bytes=%d exportMs=%d%n",bytes.length,(System.nanoTime()-started)/1_000_000);
    }
}
