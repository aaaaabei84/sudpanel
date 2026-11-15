package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.adb.Device;
import com.sudpanel.api.ApiRunner;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.backup.MaintenanceGate;
import com.sudpanel.backup.MaintenanceService;
import com.sudpanel.backup.MaintenanceWriteFilter;
import com.sudpanel.runner.RunService;
import com.sudpanel.web.GlobalExceptionHandler;
import com.sudpanel.web.PerfMonitorController;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class PerfMonitorServiceTest {
    AdbClient adb;
    PerfMonitorCollector collector;
    PerfMonitorCollector.Reader reader;
    CalibrationService calibration;
    PerfMonitorService service;

    @BeforeEach void setup() {
        adb = mock(AdbClient.class); collector = mock(PerfMonitorCollector.class);
        reader = mock(PerfMonitorCollector.Reader.class);
        calibration = mock(CalibrationService.class);
        when(calibration.pkg()).thenReturn("com.fixture.app");
        when(adb.devices()).thenReturn(List.of(new Device<>("fixture", "device", "fake")));
        when(adb.getState("fixture")).thenReturn("device");
        when(collector.open("fixture", "com.fixture.app")).thenReturn(reader);
        when(reader.read()).thenAnswer(call -> new PerfMonitorCollector.Reading(42, sample(42, 100)));
        service = new PerfMonitorService(adb, collector, calibration, mock(PerfMonitorRecords.class));
    }

    @AfterEach void close() { service.close(); }

    PerfCollector.Sample sample(int pid, long ticks) {
        return new PerfCollector.Sample(System.currentTimeMillis(), 1024, 2048, 120.0,
                8, 2, 3, 8, 100, 200, 300, 100, 200, 124,
                new PerfCollector.Quality(1, pid, 600L, null, null, ticks,
                        Map.of("process", new PerfCollector.Source("OK", "PROC_STAT", null))));
    }

    PerfMonitorService.Snapshot start() { return service.start("fixture", "com.fixture.app", 1000L); }

    void await(BooleanSupplier condition) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (!condition.getAsBoolean() && System.nanoTime() < deadline) Thread.sleep(5);
        assertThat(condition.getAsBoolean()).isTrue();
    }

    void awaitSamples(long count) throws Exception {
        await(() -> service.snapshot().liveSampling() != null && service.snapshot().liveSampling().totalSamples() >= count);
    }

    @Test void omittedIntervalDefaultsToFourSamplesPerSecond() throws Exception {
        assertThat(service.snapshot().sampleIntervalMs()).isEqualTo(250);
        var started = service.start("fixture", "com.fixture.app", null);
        assertThat(started.sampleIntervalMs()).isEqualTo(250);
        awaitSamples(4);
        var live = service.snapshot().liveSampling();
        assertThat(live.sampleIntervalMs()).isEqualTo(250);
        assertThat(live.samples()).hasSizeGreaterThanOrEqualTo(4);
        assertThat(live.samples().get(3).sample().quality().offsetMs())
                .isGreaterThan(live.samples().getFirst().sample().quality().offsetMs());
    }

    @Test void acceptsExplicit250MsAndPreservesExistingIntervals() throws Exception {
        for (long interval : List.of(250L, 1000L, 2000L, 5000L)) {
            var started = service.start("fixture", "com.fixture.app", interval);
            assertThat(started.sampleIntervalMs()).isEqualTo(interval);
            service.stop(started.sessionId());
            await(() -> !service.hasExecutionOwner());
        }
    }

    @Test void independentSessionCollectsWithoutCreatingPerfRunsAndGetOnlyReadsExistingData() throws Exception {
        var first = start();
        awaitSamples(1);
        var snapshot = service.snapshot();
        assertThat(snapshot.sessionId()).isEqualTo(first.sessionId());
        assertThat(snapshot.status()).isEqualTo(PerfMonitorService.Status.RUNNING);
        assertThat(snapshot.pid()).isEqualTo(42);
        assertThat(snapshot.liveSampling().samples().getFirst().sample().nativeHeapKb()).isEqualTo(200);
        int reads = mockingDetails(reader).getInvocations().size();
        for (int i = 0; i < 100; i++) service.snapshot();
        assertThat(mockingDetails(reader).getInvocations()).hasSize(reads);
        verify(adb, never()).tap(anyString(), anyInt(), anyInt());
        verify(adb, never()).startApp(anyString(), anyString());
        verify(adb, never()).wakeScreen(anyString());
        verify(adb, never()).logcatClear(anyString());
        verify(adb, never()).setStayOn(anyString(), anyBoolean());
        verify(adb, never()).shell(anyString(), anyString(), anyLong());
    }

    @Test void validatesDevicePackageAndIntervalBeforeStartingAnySampler() {
        assertThatThrownBy(() -> service.start("fixture", "com.fake;reboot", 1000L)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> service.start("fixture", "com.fixture.app", 10L)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> service.start("fixture", "com.fixture.app", 100L)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> service.start("unknown", "com.fixture.app", 1000L)).isInstanceOf(IllegalArgumentException.class);
        assertThat(service.hasExecutionOwner()).isFalse();
        verifyNoInteractions(collector);
    }

    @Test void duplicateStartSharesOneOwnerAndLateStopCannotStopANewerSession() throws Exception {
        var first = start();
        assertThat(start().sessionId()).isEqualTo(first.sessionId());
        assertThatThrownBy(() -> service.start("fixture", "com.other.app", 1000L))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class)
                .hasMessageContaining("409");
        awaitSamples(1);
        service.stop(first.sessionId());
        await(() -> !service.hasExecutionOwner());
        assertThat(service.snapshot().status()).isEqualTo(PerfMonitorService.Status.STOPPED);
        assertThat(service.snapshot().liveSampling().samples()).hasSize(1);
        var second = start();
        assertThat(second.sessionId()).isNotEqualTo(first.sessionId());
        assertThatThrownBy(() -> service.stop(first.sessionId())).hasMessageContaining("会话已变化");
        assertThat(service.hasExecutionOwner()).isTrue();
    }

    @Test void twoStartsValidatingConcurrentlyStillCreateExactlyOneSession() throws Exception {
        var validation = new java.util.concurrent.CyclicBarrier(2);
        when(adb.devices()).thenAnswer(call -> {
            validation.await(3, TimeUnit.SECONDS);
            return List.of(new Device<>("fixture", "device", "fake"));
        });
        var first = CompletableFuture.supplyAsync(this::start);
        var second = CompletableFuture.supplyAsync(this::start);
        assertThat(first.get(4, TimeUnit.SECONDS).sessionId()).isEqualTo(second.get(4, TimeUnit.SECONDS).sessionId());
        assertThat(service.hasExecutionOwner()).isTrue();
    }

    @Test void immediateStopBeforeWorkerEntryAlwaysReleasesAndCloseRejectsNewStart() throws Exception {
        for (int i = 0; i < 20; i++) {
            var started = start();
            service.stop(started.sessionId());
            await(() -> !service.hasExecutionOwner());
            assertThat(service.snapshot().status()).isEqualTo(PerfMonitorService.Status.STOPPED);
        }
        start(); service.close();
        assertThat(service.hasExecutionOwner()).isFalse();
        assertThatThrownBy(this::start).hasMessageContaining("正在退出");
    }

    @Test void stoppingKeepsMaintenanceBusyUntilInFlightReadActuallyReturnsAndDropsLateResult() throws Exception {
        var entered = new CountDownLatch(1); var release = new CountDownLatch(1);
        when(reader.read()).thenAnswer(call -> {
            entered.countDown();
            while (release.getCount() > 0) {
                try { release.await(100, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) { }
            }
            return new PerfMonitorCollector.Reading(42, sample(42, 100));
        });
        var maintenance = new MaintenanceActivity(provider(mock(RunService.class)), provider(mock(PerfRunService.class)), provider(mock(ApiRunner.class)));
        maintenance.setMonitor(provider(service));
        var first = start();
        try {
            assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
            var stop = service.stop(first.sessionId());
            assertThat(stop.status()).isEqualTo(PerfMonitorService.Status.STOPPING);
            assertThat(maintenance.busy()).isTrue();
            assertThatThrownBy(this::start).hasMessageContaining("正在停止");
        } finally { release.countDown(); }
        await(() -> !service.hasExecutionOwner());
        assertThat(maintenance.busy()).isFalse();
        assertThat(service.snapshot().liveSampling()).isNull();
    }

    @Test void slowSamplingNeverRunsInParallelOrQueuesCatchUpCommands() throws Exception {
        var calls = new AtomicInteger(); var concurrent = new AtomicInteger(); var peak = new AtomicInteger();
        var entered = new CountDownLatch(1); var release = new CountDownLatch(1);
        when(reader.read()).thenAnswer(call -> {
            int active = concurrent.incrementAndGet(); peak.accumulateAndGet(active, Math::max); calls.incrementAndGet(); entered.countDown();
            try { release.await(3, TimeUnit.SECONDS); return new PerfMonitorCollector.Reading(42, sample(42, 100)); }
            finally { concurrent.decrementAndGet(); }
        });
        var started = service.start("fixture", "com.fixture.app", 250L);
        try {
            assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
            Thread.sleep(600);
            assertThat(calls).hasValue(1); assertThat(peak).hasValue(1);
            service.stop(started.sessionId());
        } finally { release.countDown(); }
        await(() -> !service.hasExecutionOwner());
        assertThat(calls).hasValue(1);
    }

    @Test void overdueReadStartsNextPointWithoutArtificiallyWaitingForAnotherSlot() throws Exception {
        var calls = new AtomicInteger();
        var firstEntered = new CountDownLatch(1); var release = new CountDownLatch(1); var secondEntered = new CountDownLatch(1);
        when(reader.read()).thenAnswer(call -> {
            if (calls.incrementAndGet() == 1) {
                firstEntered.countDown();
                release.await(3, TimeUnit.SECONDS);
            } else secondEntered.countDown();
            return new PerfMonitorCollector.Reading(42, sample(42, 100));
        });
        var started = service.start("fixture", "com.fixture.app", 250L);
        try {
            assertThat(firstEntered.await(3, TimeUnit.SECONDS)).isTrue();
            Thread.sleep(300);
            release.countDown();
            assertThat(secondEntered.await(150, TimeUnit.MILLISECONDS)).isTrue();
        } finally { release.countDown(); service.stop(started.sessionId()); }
        await(() -> !service.hasExecutionOwner());
    }

    @Test void pidAndSamePidStartTicksChangesCreateNewStreamsWithoutOldPoints() throws Exception {
        var pid = new AtomicInteger(42); var ticks = new AtomicLong(100);
        when(reader.read()).thenAnswer(call -> new PerfMonitorCollector.Reading(pid.get(), sample(pid.get(), ticks.get())));
        start(); awaitSamples(1);
        var first = service.snapshot().liveSampling();
        pid.set(77); ticks.set(200);
        await(() -> service.snapshot().pid() != null && service.snapshot().pid() == 77 && !service.snapshot().liveSampling().streamId().equals(first.streamId()));
        awaitSamples(1);
        var second = service.snapshot().liveSampling();
        assertThat(second.samples()).allSatisfy(entry -> assertThat(entry.sample().quality().pid()).isEqualTo(77));
        ticks.set(300);
        await(() -> !service.snapshot().liveSampling().streamId().equals(second.streamId()));
        awaitSamples(1);
        assertThat(service.snapshot().liveSampling().samples().getFirst().sample().quality().offsetMs()).isZero();
        assertThat(service.snapshot().liveSampling().samples()).allSatisfy(entry -> assertThat(entry.sample().quality().processStartTicks()).isEqualTo(300));
    }

    @Test void disconnectedOrMissingAppRetainsOldChartAndRecoveryStartsFresh() throws Exception {
        var device = new AtomicReference<>("device"); var pid = new AtomicReference<Integer>(42);
        when(adb.getState(anyString())).thenAnswer(call -> device.get());
        when(reader.read()).thenAnswer(call -> {
            if (!"device".equals(device.get())) throw new IllegalStateException("disconnected");
            return new PerfMonitorCollector.Reading(pid.get(), pid.get() == null ? null : sample(pid.get(), 100));
        });
        start(); awaitSamples(1); var first = service.snapshot().liveSampling();
        device.set("offline");
        await(() -> service.snapshot().status() == PerfMonitorService.Status.WAIT_DEVICE);
        assertThat(service.snapshot().liveSampling().streamId()).isEqualTo(first.streamId());
        assertThat(service.snapshot().liveSampling().samples()).isNotEmpty();
        device.set("device"); pid.set(null);
        await(() -> service.snapshot().status() == PerfMonitorService.Status.WAIT_APP);
        assertThat(service.snapshot().liveSampling().samples()).isNotEmpty();
        pid.set(42);
        await(() -> !service.snapshot().liveSampling().streamId().equals(first.streamId()));
        awaitSamples(1);
        assertThat(service.snapshot().liveSampling().samples().getFirst().index()).isEqualTo(1);
    }

    @Test void changedDuringCommandIsDiscardedAndUnknownMetricsStayNull() throws Exception {
        var calls = new AtomicInteger();
        when(reader.read()).thenAnswer(call -> {
            if (calls.incrementAndGet() == 1) return new PerfMonitorCollector.Reading(42, sample(42, 100).withQuality(new PerfCollector.Quality(1, 42, 30L, null, null, 100L,
                    Map.of("process", new PerfCollector.Source("CHANGED", "PROC_STAT", null)))));
            return new PerfMonitorCollector.Reading(42, new PerfCollector.Sample(System.currentTimeMillis(), null, null, null, null, null, null, null,
                    null, null, null, null, null, null, new PerfCollector.Quality(1, 42, 30L, null, null, 200L, Map.of())));
        });
        start();
        await(() -> service.snapshot().status() == PerfMonitorService.Status.WAIT_APP);
        var rejected = service.snapshot().liveSampling();
        assertThat(rejected.samples()).isEmpty();
        awaitSamples(1);
        assertThat(service.snapshot().liveSampling().streamId()).isNotEqualTo(rejected.streamId());
        assertThat(service.snapshot().liveSampling().samples().getFirst().sample().cpuPercent()).isNull();
        assertThat(service.snapshot().liveSampling().samples().getFirst().sample().nativeHeapKb()).isNull();
    }

    @Test void optionsOnlyReadsExplicitDeviceAppsAndRejectsPartialOrMalformedLists() {
        assertThat(service.options(null).packages()).isEmpty();
        verifyNoInteractions(adb);
        when(adb.shell("fixture", "pm list packages -3", 10)).thenReturn(new AdbClient.ExecResult(0, "package:com.z.app\npackage:com.fixture.app\n", ""));
        assertThat(service.options("fixture").packages()).containsExactly("com.fixture.app", "com.z.app");
        when(adb.shell("fixture", "pm list packages -3", 10)).thenReturn(new AdbClient.ExecResult(0, "package:com.good.app\nUNKNOWN", ""));
        assertThatThrownBy(() -> service.options("fixture")).hasMessageContaining("未使用部分结果");
        verifyNoInteractions(collector);
    }

    @Test void httpContractIncludesAllMetricsNullsAndStopRetainsSamplesWithReadOnlyPolling() throws Exception {
        var mvc = mvc(null);
        mvc.perform(get("/api/monitor")).andExpect(status().isOk()).andExpect(jsonPath("$.status").value("IDLE"));
        var response = mvc.perform(post("/api/monitor/start").contentType("application/json")
                        .content("{\"device\":\"fixture\",\"packageName\":\"com.fixture.app\",\"sampleIntervalMs\":1000}"))
                .andExpect(status().isOk()).andReturn();
        String id = new ObjectMapper().readTree(response.getResponse().getContentAsByteArray()).path("sessionId").asText();
        awaitSamples(1);
        mvc.perform(get("/api/monitor")).andExpect(status().isOk())
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.cpuPercent").value(120.0))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.pssKb").value(1024))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.rssKb").value(2048))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.javaHeapKb").value(100))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.nativeHeapKb").value(200))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.graphicsKb").value(300))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.codeKb").value(100))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.privateOtherKb").value(200))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.systemKb").value(124))
                .andExpect(jsonPath("$.liveSampling.samples[0].sample.quality.offsetMs").value(0));
        when(reader.read()).thenReturn(new PerfMonitorCollector.Reading(42, new PerfCollector.Sample(
                System.currentTimeMillis(), null, null, null, null, null, null, null,
                null, null, null, null, null, null,
                new PerfCollector.Quality(1, 42, 600L, null, null, 100L, Map.of()))));
        awaitSamples(2);
        var missingResponse = mvc.perform(get("/api/monitor")).andExpect(status().isOk())
                .andExpect(jsonPath("$.liveSampling.samples[1].sample.quality.intervalMs").isNumber())
                .andReturn();
        var missing = new ObjectMapper().readTree(missingResponse.getResponse().getContentAsByteArray())
                .path("liveSampling").path("samples").get(1).path("sample");
        for (String field : List.of("cpuPercent", "cpuCores", "pssKb", "rssKb", "javaHeapKb", "nativeHeapKb",
                "graphicsKb", "codeKb", "privateOtherKb", "systemKb")) {
            assertThat(missing.has(field)).as("missing field must remain present: %s", field).isTrue();
            assertThat(missing.path(field).isNull()).as("unknown must not become zero: %s", field).isTrue();
        }
        mvc.perform(post("/api/monitor/" + id + "/stop")).andExpect(status().isOk());
        await(() -> !service.hasExecutionOwner());
        int calls = mockingDetails(reader).getInvocations().size();
        mvc.perform(get("/api/monitor")).andExpect(status().isOk()).andExpect(jsonPath("$.status").value("STOPPED"))
                .andExpect(jsonPath("$.liveSampling.state").value("FINISHED"))
                .andExpect(jsonPath("$.liveSampling.samples.length()").value(2));
        assertThat(mockingDetails(reader).getInvocations()).hasSize(calls);
        mvc.perform(post("/api/monitor/start").contentType("application/json").content("{}")
                        .header("X-Forwarded-For", "127.0.0.1").with(request -> { request.setRemoteAddr("198.51.100.7"); return request; }))
                .andExpect(status().isForbidden());
    }

    @Test void maintenanceStageBlocksNewStartButStillAllowsReadAndStop() throws Exception {
        var maintenance = mock(MaintenanceService.class);
        var mvc = mvc(new MaintenanceWriteFilter(new MaintenanceGate(), maintenance));
        when(maintenance.staged()).thenReturn(true);
        mvc.perform(post("/api/monitor/start").contentType("application/json")
                        .content("{\"device\":\"fixture\",\"packageName\":\"com.fixture.app\"}"))
                .andExpect(status().isConflict());
        verifyNoInteractions(collector);
        mvc.perform(get("/api/monitor")).andExpect(status().isOk());
        when(maintenance.staged()).thenReturn(false);
        var started = start();
        when(maintenance.staged()).thenReturn(true);
        mvc.perform(post("/api/monitor/" + started.sessionId() + "/stop")).andExpect(status().isOk());
    }

    MockMvc mvc(MaintenanceWriteFilter filter) {
        var builder = MockMvcBuilders.standaloneSetup(new PerfMonitorController(service)).setControllerAdvice(new GlobalExceptionHandler());
        if (filter != null) builder.addFilters(filter);
        return builder.build();
    }

    @SuppressWarnings("unchecked")
    static <T> ObjectProvider<T> provider(T value) {
        ObjectProvider<T> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(value);
        return provider;
    }
}
