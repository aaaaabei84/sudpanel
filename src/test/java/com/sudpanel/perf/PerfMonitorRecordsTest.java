package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.adb.Device;
import com.sudpanel.web.GlobalExceptionHandler;
import com.sudpanel.web.PerfMonitorController;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class PerfMonitorRecordsTest {
    @TempDir Path dir;
    JdbcTemplate jdbc;
    PerfMonitorRecords records;
    PerfMonitorService service;
    AdbClient adb;
    PerfMonitorCollector collector;
    PerfMonitorCollector.Reader reader;
    CalibrationService calibration;

    @BeforeEach void setup() {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dir.resolve("monitor.db")));
        records = new PerfMonitorRecords(jdbc, new ObjectMapper());
        adb = mock(AdbClient.class); collector = mock(PerfMonitorCollector.class); reader = mock(PerfMonitorCollector.Reader.class); calibration = mock(CalibrationService.class);
        when(adb.devices()).thenReturn(List.of(new Device<>("fixture", "device", "Fixture")));
        when(collector.open("fixture", "com.fixture.game")).thenReturn(reader);
        when(reader.read()).thenAnswer(call -> new PerfMonitorCollector.Reading(42, sample(42, System.currentTimeMillis()).timed(0, null)));
        service = new PerfMonitorService(adb, collector, calibration, records);
    }

    @AfterEach void stop() { service.close(); }

    static PerfCollector.Sample sample(int pid, long timestamp) {
        return new PerfCollector.Sample(timestamp, 1024, 2048, null, null, null, null, 8,
                100, 200, null, 300, 100, 324, new PerfCollector.Quality(1, pid, 20L, null, null, (long)pid, Map.of()));
    }

    PerfMonitorRecords.Archive archive(int count) {
        var points = new ArrayList<PerfLiveSamples.Entry>();
        for (int index = 0; index < count; index++) points.add(new PerfLiveSamples.Entry(index + 1L, sample(index < 310 ? 42 : 77, index * 250L).timed(index * 250L, index == 0 ? null : 250L)));
        return new PerfMonitorRecords.Archive(UUID.randomUUID().toString(), "fixture", "com.fixture.game", 250,
                "2026-10-20T01:00:00Z", "2026-10-20T01:01:00Z", 60000, List.copyOf(points));
    }

    static void await(BooleanSupplier condition) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (!condition.getAsBoolean() && System.nanoTime() < deadline) Thread.sleep(5);
        assertThat(condition.getAsBoolean()).isTrue();
    }

    @Test void completeArchiveOutlivesThe300PointWindowAndRestartWithNullMetricsAndProcessHistory() {
        String key = UUID.randomUUID().toString();
        var saved = records.save(archive(611), "  Fixture Game  ", "multiple processes", key);
        assertThat(saved.gameName()).isEqualTo("Fixture Game");
        assertThat(saved.sampleCount()).isEqualTo(611);
        assertThat(records.detail(saved.id(), 0).liveSampling().samples()).hasSize(300);
        assertThat(records.detail(saved.id(), 300).liveSampling().samples()).hasSize(300);
        var last = records.detail(saved.id(), 600);
        assertThat(last.liveSampling().samples()).hasSize(11);
        assertThat(last.liveSampling().samples().getFirst().index()).isEqualTo(601);
        assertThat(last.liveSampling().samples().getFirst().sample().quality().offsetMs()).isEqualTo(150000);
        assertThat(last.liveSampling().samples().getFirst().sample().quality().pid()).isEqualTo(77);
        assertThat(last.liveSampling().samples().getFirst().sample().cpuPercent()).isNull();
        assertThat(last.liveSampling().samples().getFirst().sample().graphicsKb()).isNull();
        var reopened = new PerfMonitorRecords(new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dir.resolve("monitor.db"))), new ObjectMapper());
        assertThat(reopened.list(0).records()).containsExactly(saved);
        assertThat(reopened.detail(saved.id(), 600)).isEqualTo(last);
        assertThat(records.save(archive(1), "Fixture Game", "multiple processes", key).id()).isEqualTo(saved.id());
        assertThat(records.list(0).total()).isEqualTo(1);
        records.delete(saved.id());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM perf_monitor_record_sample", Long.class)).isZero();
    }

    @Test void fullBackupAndActualStartupRestoreRetainBothRecordTablesAndEveryPage() throws Exception {
        new com.sudpanel.api.ApiRepository(jdbc);
        var maintenance = new com.sudpanel.backup.MaintenanceService(jdbc, dir.resolve("monitor.db"),
                new com.sudpanel.backup.MaintenanceGate(), service::hasExecutionOwner);
        var saved = records.save(archive(611), "backed-up fixture", "restore fixture", UUID.randomUUID().toString());
        var backup = maintenance.backup();
        assertThat(backup.counts()).containsEntry("perf_monitor_record", 1L).containsEntry("perf_monitor_record_sample", 611L);
        records.delete(saved.id());
        var preview = maintenance.preview(java.nio.file.Files.readAllBytes(maintenance.backupFile(backup.id())));
        assertThat(preview.differences()).anyMatch(diff -> diff.table().equals("perf_monitor_record_sample") && diff.delta() == 611);
        maintenance.stage(preview.id(), preview.sha256());
        try (var dataSource = com.sudpanel.backup.OfflineRestore.open(dir.resolve("monitor.db"))) {
            var restored = new PerfMonitorRecords(new JdbcTemplate(dataSource), new ObjectMapper());
            assertThat(restored.list(0).records()).containsExactly(saved);
            assertThat(restored.detail(saved.id(), 0).liveSampling().samples()).hasSize(300);
            assertThat(restored.detail(saved.id(), 300).liveSampling().samples()).hasSize(300);
            assertThat(restored.detail(saved.id(), 600).liveSampling().samples()).hasSize(11);
        }
        assertThat(maintenance.restoreStatus().get("lastResult").toString()).contains("RESTORED");
    }

    @Test void invalidNamesEmptySnapshotsAndInvalidPagesDoNotPartiallyPersist() {
        for (String name : List.of("", " ", "x".repeat(101))) assertThatThrownBy(() -> records.save(archive(1), name, null, UUID.randomUUID().toString())).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> records.save(archive(1), "fixture", "x".repeat(2001), UUID.randomUUID().toString())).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> records.save(archive(1), "fixture", null, "bad-key")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> records.save(archive(0), "fixture", null, UUID.randomUUID().toString())).hasMessageContaining("没有可保存");
        assertThat(records.list(0).total()).isZero();
        var saved = records.save(archive(1), "fixture", null, UUID.randomUUID().toString());
        assertThatThrownBy(() -> records.detail(saved.id(), -1)).hasMessageContaining("片段位置");
        assertThatThrownBy(() -> records.detail(saved.id(), 1)).hasMessageContaining("片段位置");
        assertThatThrownBy(() -> records.list(-1)).hasMessageContaining("页码");
    }

    @Test void failedSampleInsertRollsBackHeaderAndEveryPoint() {
        jdbc.execute("CREATE TRIGGER reject_monitor_sample BEFORE INSERT ON perf_monitor_record_sample WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT,'fixture');END");
        assertThatThrownBy(() -> records.save(archive(3), "fixture", "", UUID.randomUUID().toString())).isInstanceOf(RuntimeException.class);
        assertThat(records.list(0).total()).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM perf_monitor_record_sample", Long.class)).isZero();
    }

    @Test void nullAndEmptyObjectSamplesCannotClaimFinishedHistory() {
        var saved = records.save(archive(611), "corrupt fixture", "", UUID.randomUUID().toString());
        for (String json : List.of("null", "{}", "{\"pssKb\":1}")) {
            jdbc.update("UPDATE perf_monitor_record_sample SET sample_json=? WHERE record_id=? AND seq=301", json, saved.id());
            assertThatThrownBy(() -> records.detail(saved.id(), 300)).hasMessageContaining("损坏");
        }
    }

    @Test void missingSavedPointIsReportedInsteadOfSilentlyShiftingThePage() {
        var saved = records.save(archive(611), "fixture", "", UUID.randomUUID().toString());
        jdbc.update("DELETE FROM perf_monitor_record_sample WHERE record_id=? AND seq=2", saved.id());
        assertThatThrownBy(() -> records.detail(saved.id(), 0)).hasMessageContaining("采样不完整");
        assertThat(records.list(0).records()).containsExactly(saved);
    }

    @Test void savingDuringSamplingAndClearingNeverMutatesSavedRecordAndProcessChangeKeepsHistory() throws Exception {
        AtomicInteger pid = new AtomicInteger(42);
        when(reader.read()).thenAnswer(call -> new PerfMonitorCollector.Reading(pid.get(), sample(pid.get(), System.currentTimeMillis())));
        String session = service.start("fixture", "com.fixture.game", 250L).sessionId();
        await(() -> service.snapshot().recordSampleCount() >= 2);
        var saved = service.save(session, "fixture", "in progress", UUID.randomUUID().toString());
        long savedCount = saved.sampleCount();
        assertThat(service.hasExecutionOwner()).isTrue();
        pid.set(77);
        await(() -> Integer.valueOf(77).equals(service.snapshot().pid()));
        assertThat(service.snapshot().recordSampleCount()).isGreaterThan((int)savedCount);
        var changed = service.save(session, "fixture", "after process change", UUID.randomUUID().toString());
        assertThat(records.detail(changed.id(), 0).liveSampling().samples()).anySatisfy(point -> assertThat(point.sample().quality().pid()).isEqualTo(42)).anySatisfy(point -> assertThat(point.sample().quality().pid()).isEqualTo(77));
        var cleared = service.clear(session);
        assertThat(cleared.recordSampleCount()).isZero();
        assertThat(cleared.liveSampling().samples()).isEmpty();
        assertThat(service.hasExecutionOwner()).isTrue();
        assertThat(records.detail(saved.id(), 0).liveSampling().samples()).hasSize((int)savedCount);
        await(() -> service.snapshot().recordSampleCount() >= 1);
        service.stop(session); await(() -> !service.hasExecutionOwner());
        var finalSave = service.save(session, "fixture", "after clear", UUID.randomUUID().toString());
        assertThat(finalSave.startedAt()).isEqualTo(cleared.recordStartedAt());
        assertThat(finalSave.durationMs()).isEqualTo(service.snapshot().recordDurationMs());
        Thread.sleep(20);
        assertThat(service.snapshot().recordDurationMs()).isEqualTo(finalSave.durationMs());
        assertThat(records.list(0).records().stream().filter(r -> !r.autoSaved())).hasSize(3);
        assertThat(records.list(0).records().stream().filter(PerfMonitorRecords.Summary::autoSaved)).hasSize(2).allSatisfy(r -> assertThat(r.captureState()).isEqualTo("STOPPED"));
        assertThatThrownBy(() -> service.clear("stale-session")).hasMessageContaining("会话已变化");
    }

    @Test void slowPersistenceDoesNotHoldThe4HzSamplingLockAndSnapshotIsImmutable() throws Exception {
        var blockedStore = mock(PerfMonitorRecords.class);
        CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
        var captured = new java.util.concurrent.atomic.AtomicReference<PerfMonitorRecords.Archive>();
        when(blockedStore.save(any(), anyString(), anyString(), anyString())).thenAnswer(call -> {
            var value = call.getArgument(0, PerfMonitorRecords.Archive.class); captured.set(value); entered.countDown();
            release.await(4, TimeUnit.SECONDS); return null;
        });
        service.close(); service = new PerfMonitorService(adb, collector, calibration, blockedStore);
        String session = service.start("fixture", "com.fixture.game", 250L).sessionId();
        await(() -> service.snapshot().recordSampleCount() >= 1);
        var pending = CompletableFuture.runAsync(() -> service.save(session, "fixture", "", UUID.randomUUID().toString()));
        try {
            assertThat(entered.await(2, TimeUnit.SECONDS)).isTrue();
            int capturedCount = captured.get().samples().size();
            await(() -> service.snapshot().recordSampleCount() >= capturedCount + 3);
            assertThat(captured.get().samples()).hasSize(capturedCount);
            assertThat(service.hasExecutionOwner()).isTrue();
        } finally { release.countDown(); pending.get(3, TimeUnit.SECONDS); }
    }

    @Test void fullCapacitySqliteSaveAndPageReadLeaveSamplerRunningAtMeasuredCadence() throws Exception {
        var full = archive(PerfMonitorService.RECORD_CAPACITY);
        var timestamps = new java.util.concurrent.CopyOnWriteArrayList<Long>();
        when(reader.read()).thenAnswer(call -> {
            timestamps.add(System.nanoTime());
            return new PerfMonitorCollector.Reading(42, sample(42, System.currentTimeMillis()));
        });
        String session = service.start("fixture", "com.fixture.game", 250L).sessionId();
        await(() -> timestamps.size() >= 2);
        long started = System.nanoTime();
        var saved = records.save(full, "full-capacity fixture", "", UUID.randomUUID().toString());
        long savedAt = System.nanoTime();
        var detail = records.detail(saved.id(), 119700);
        long readAt = System.nanoTime();
        await(() -> timestamps.size() >= 6);
        service.stop(session); await(() -> !service.hasExecutionOwner());
        long maximumGap = 0;
        for (int index = 1; index < timestamps.size(); index++) maximumGap = Math.max(maximumGap, timestamps.get(index) - timestamps.get(index - 1));
        System.out.printf("Monitor capacity benchmark: points=%d saveMs=%d pageMs=%d sampled=%d maxIntervalMs=%d%n", saved.sampleCount(), TimeUnit.NANOSECONDS.toMillis(savedAt - started), TimeUnit.NANOSECONDS.toMillis(readAt - savedAt), timestamps.size(), TimeUnit.NANOSECONDS.toMillis(maximumGap));
        assertThat(saved.sampleCount()).isEqualTo(PerfMonitorService.RECORD_CAPACITY);
        assertThat(detail.liveSampling().samples()).hasSize(300);
        assertThat(TimeUnit.NANOSECONDS.toMillis(maximumGap)).isLessThan(1500);
    }

    @Test void capacityLimitStopsCooperativelyWithoutDroppingAnyPoint() throws Exception {
        service.close(); service = new PerfMonitorService(adb, collector, calibration, records, 3);
        String session = service.start("fixture", "com.fixture.game", 250L).sessionId();
        await(() -> !service.hasExecutionOwner());
        assertThat(service.snapshot().status()).isEqualTo(PerfMonitorService.Status.STOPPED);
        assertThat(service.snapshot().recordSampleCount()).isEqualTo(3);
        assertThat(service.snapshot().message()).contains("上限");
        assertThat(service.save(session, "fixture", "", UUID.randomUUID().toString()).sampleCount()).isEqualTo(3);
    }

    @Test void clearDropsTheReadAlreadyInFlightAndDoesNotReintroduceOldPoints() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        CountDownLatch first = new CountDownLatch(1), releaseFirst = new CountDownLatch(1), second = new CountDownLatch(1), releaseSecond = new CountDownLatch(1);
        when(reader.read()).thenAnswer(call -> {
            if (calls.incrementAndGet() == 1) { first.countDown(); releaseFirst.await(3, TimeUnit.SECONDS); }
            else { second.countDown(); releaseSecond.await(3, TimeUnit.SECONDS); }
            return new PerfMonitorCollector.Reading(42, sample(42, System.currentTimeMillis()));
        });
        String session = service.start("fixture", "com.fixture.game", 250L).sessionId();
        try {
            assertThat(first.await(2, TimeUnit.SECONDS)).isTrue();
            service.clear(session); releaseFirst.countDown();
            assertThat(second.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(service.snapshot().recordSampleCount()).isZero();
        } finally { releaseFirst.countDown(); releaseSecond.countDown(); }
        await(() -> service.snapshot().recordSampleCount() > 0);
    }

    @Test void httpSaveClearHistoryAndDeletionValidateLoopbackAndNeverReplayPhoneActions() throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(new PerfMonitorController(service)).setControllerAdvice(new GlobalExceptionHandler()).build();
        String session = service.start("fixture", "com.fixture.game", 250L).sessionId();
        await(() -> service.snapshot().recordSampleCount() > 0);
        mvc.perform(post("/api/monitor/" + session + "/save").contentType("application/json").content("{\"gameName\":\"fixture\",\"note\":\"\",\"saveKey\":\"" + UUID.randomUUID() + "\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.gameName").value("fixture")).andExpect(jsonPath("$.sampleCount").isNumber());
        var saved = records.list(0).records().stream().filter(r -> !r.autoSaved()).findFirst().orElseThrow();
        mvc.perform(get("/api/monitor/records")).andExpect(status().isOk()).andExpect(jsonPath("$.total").value(2));
        mvc.perform(get("/api/monitor/records/" + saved.id())).andExpect(status().isOk()).andExpect(jsonPath("$.liveSampling.samples[0].sample.quality.offsetMs").isNumber());
        mvc.perform(post("/api/monitor/" + session + "/clear")).andExpect(status().isOk()).andExpect(jsonPath("$.recordSampleCount").value(0));
        mvc.perform(delete("/api/monitor/records/" + saved.id()).with(request -> { request.setRemoteAddr("192.0.2.7"); return request; })).andExpect(status().isForbidden());
        mvc.perform(delete("/api/monitor/records/" + saved.id())).andExpect(status().isOk());
        mvc.perform(get("/api/monitor/records/" + saved.id())).andExpect(status().isNotFound());
        verify(adb, never()).tap(anyString(), anyInt(), anyInt()); verify(adb, never()).startApp(anyString(), anyString());
    }
}
