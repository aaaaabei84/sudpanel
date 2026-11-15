package com.sudpanel.perf;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class PerfTimelineFlowTest {
    @TempDir Path temp;
    JdbcTemplate jdbc;PerfRepository repo;PerfTimelineStore store;
    @BeforeEach void setup(){
        jdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+temp.resolve("test.db")));
        repo=new PerfRepository(jdbc);store=new PerfTimelineStore(repo,jdbc,new ObjectMapper());
    }
    @Test void legacyAndResumedPhasesExportWithoutDuplicatesOrInventedGaps() throws Exception {
        long base=1_800_000_000_000L,run=repo.insertRun("fixture","NORMAL","5,6",2,30,100);
        long oldLoop=repo.insertLoop(run,5,1),next=repo.insertLoop(run,5,2);
        var old=PerfMonitorRecordsTest.sample(10,base);
        repo.insertSamples(oldLoop,List.of(old));
        repo.insertSamples(next,List.of(PerfMonitorRecordsTest.sample(10,base+3_605_000),PerfMonitorRecordsTest.sample(10,base+3_610_000)));
        store.point(run,5,"next",2,null,"进入",5000,10,PerfMonitorRecordsTest.sample(10,base+3_600_000));
        store.point(run,5,"next",2,next,"局内",5000,10,PerfMonitorRecordsTest.sample(10,base+3_605_000));
        store.point(run,6,"other",1,null,"进入",5000,10,old);
        store.event(run,5,base+3_600_000,2,"BREAK","恢复采样",null);
        var view=store.view(run,5,null,null,false);
        assertThat((List<?>)view.get("points")).hasSize(2);
        var minute=store.view(run,5,base+3_600_000,base+3_660_000,true);
        assertThat((List<?>)minute.get("points")).hasSize(3);
        var output=new java.io.ByteArrayOutputStream();store.csv(run,5,output);
        assertThat(output.toString(java.nio.charset.StandardCharsets.UTF_8).lines().count()).isEqualTo(5);
        assertThatThrownBy(()->store.view(run,5,base,base+3600000,true)).hasMessageContaining("一分钟");
        jdbc.update("DELETE FROM perf_run WHERE id=?",run);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM perf_timeline_point",Integer.class)).isZero();
    }
    @Test void recorderKeepsTransitionAndPrimarySamplesAndStopsWithGame() throws Exception {
        long run=repo.insertRun("fixture","NORMAL","5",1,30,100);
        var collector=mock(PerfMonitorCollector.class);var reader=mock(PerfMonitorCollector.Reader.class);
        when(collector.open("fixture","test.game")).thenReturn(reader);
        when(reader.read()).thenAnswer(i->new PerfMonitorCollector.Reading(42,PerfMonitorRecordsTest.sample(42,System.currentTimeMillis())));
        var recorder=new PerfTimelineRecorder(mock(AdbClient.class),collector,store);
        try(var capture=recorder.open(run,5,"fixture","test.game",250,15)){
            capture.phase(1,"进入",null);
            PerfMonitorRecordsTest.await(()->jdbc.queryForObject("SELECT count(*) FROM perf_timeline_point WHERE phase='进入'",Integer.class)>0);
            capture.phase(1,"局内",42L);
            capture.primary(PerfMonitorRecordsTest.sample(42,System.currentTimeMillis()),42);
            capture.phase(1,"退出",42L);
            PerfMonitorRecordsTest.await(()->jdbc.queryForObject("SELECT count(*) FROM perf_timeline_point WHERE phase='退出'",Integer.class)>0);
        }
        assertThat(jdbc.queryForObject("SELECT count(*) FROM perf_timeline_point WHERE phase='局内'",Integer.class)).isOne();
        assertThat(jdbc.queryForObject("SELECT count(*) FROM perf_timeline_event WHERE kind='END'",Integer.class)).isOne();
        assertThat(Thread.getAllStackTraces().keySet()).noneMatch(t->t.isAlive() && t.getName().equals("perf-timeline-"+run+"-5"));
    }
    static String stat(int id,String name,long ticks,long birth){
        String[] fields=new String[20];Arrays.fill(fields,"0");fields[0]="S";fields[11]=Long.toString(ticks);fields[19]=Long.toString(birth);
        return id+" ("+name+") "+String.join(" ",fields);
    }
    @Test void threadFrameRequiresSameProcessAndKeepsSameNamedThreadsSeparate(){
        var a=stat(42,"app",321,77);var b=stat(55,"render (worker)",200,93);
        var frame=PerfHotThreads.parse("P "+a+"\n"+a+"\n"+b+"\nE "+a,42,77);
        assertThat(frame.threads()).hasSize(2);assertThat(frame.threads().get(new PerfHotThreads.Key(55,93)).name()).isEqualTo("render (worker)");
        assertThatThrownBy(()->PerfHotThreads.parse("P "+a+"\n"+a+"\nE "+stat(42,"app",400,88),42,77)).hasMessageContaining("身份变化");
    }
}
