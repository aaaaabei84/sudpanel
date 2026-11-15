package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.sudpanel.adb.AdbClient;
import com.sudpanel.api.ApiExec;
import com.sudpanel.api.ApiSpec;
import com.sudpanel.config.AppProperties;
import com.sudpanel.locator.UiLocator;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.ArrayDeque;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Failed starts must leave neither an occupied room nor an apparently running game behind. */
class PerfFailedStartCleanupTest {
    @TempDir Path dir;
    PerfFrozenPlanTest fixture;
    PerfRunService.PerfRunState state;
    PerfCollector collector;
    final List<String> events = new ArrayList<>();
    ApiExec startResult;
    boolean pushed;
    boolean stopAfterPush;
    String stopOnRoomStatus;

    @BeforeEach void setup() throws Exception {
        fixture = new PerfFrozenPlanTest();
        fixture.dir = dir;
        fixture.setup();
        var props = (AppProperties) field("props").get(fixture.service);
        when(props.dbPath()).thenReturn(dir.resolve("perf.db").toString());
        field("locator").set(fixture.service, new UiLocator());
        collector = (PerfCollector) field("collector").get(fixture.service);
        when(fixture.calibration.rid(anyString())).thenAnswer(call -> call.getArgument(0));
        when(fixture.adb.getState("fake")).thenReturn("device");
        when(fixture.adb.uiDump("fake")).thenAnswer(call -> {
            if (pushed) events.add("recovery-ui");
            return "<hierarchy><node resource-id=\"perf_game_list_item\" text=\"fictional game\" bounds=\"[0,0][100,100]\"/></hierarchy>";
        });
        when(fixture.adb.logcatSnapshot("fake")).thenReturn(new AdbClient.ExecResult(0,"boundary", ""));
        when(collector.pidOf("fake", "perf_package")).thenReturn(42);
        when(fixture.runner.probeReachability(any(), anyInt())).thenReturn(true);
        long run = fixture.repo.insertRun("fake", "AI_ROOM", String.valueOf(fixture.game), 10, 20, 1L);
        state = new PerfRunService.PerfRunState(run, "fake", PerfRunService.Mode.AI_ROOM,
                List.of(fixture.game), null, Map.of(), new PerfRunService.AiCaseBinding(1, 2, 3, 4), null);
        state.currentLoop = 1;
        @SuppressWarnings("unchecked")
        var runs = (Map<Long, PerfRunService.PerfRunState>) field("runs").get(fixture.service);
        runs.put(run, state);
        startResult = result(ApiExec.FAIL, "100500", null);
        when(fixture.runner.execute(any(), anyMap(), isNull(), eq(0), eq(0))).thenAnswer(call -> {
            ApiSpec spec = call.getArgument(0);
            if (spec.id() == 1) {
                pushed = true; events.add("push");
                if (stopAfterPush) fixture.service.stop(state.id);
            } else if (spec.id() == 2) {
                events.add("start"); return startResult;
            } else if (spec.id() == 3) events.add("end");
            else if (spec.id() == 4) events.add(pushed ? "clear" : "pre-clear");
            return result(ApiExec.PASS, "0", null);
        });
    }

    @Test void rejectedStartClosesRoomBeforeUiRecoveryAndKeepsFailureEvidence() throws Exception {
        assertThat(loop()).isEqualTo("INVALID");
        assertCleanupBeforeRecovery();
        assertThat(fixture.repo.loopsOf(state.id, fixture.game)).singleElement().satisfies(loop -> {
            assertThat(loop).containsEntry("status", "INVALID");
            assertThat(String.valueOf(loop.get("invalidReason"))).contains("开局", "100500");
            assertThat(fixture.repo.samplesOf(((Number) loop.get("id")).longValue())).isEmpty();
        });
        verify(collector, never()).sample(anyString(), anyInt(), anyLong());
    }

    @Test void networkStartFailureStillClosesRoomWithoutConsumingLoopQuota() throws Exception {
        startResult = result(ApiExec.ERROR, null, "HttpTimeoutException");
        assertThat(loop()).isEqualTo("ENV_FAILURE");
        assertThat(events).containsSubsequence("push", "start", "end", "clear");
        assertThat(events.stream().filter("end"::equals)).hasSize(1);
        assertThat(events.stream().filter("clear"::equals)).hasSize(1);
        assertThat(fixture.repo.countLoops(state.id, fixture.game)).isZero();
    }

    @Test void stopAfterPushingNeverStartsGameButStillClosesRoom() throws Exception {
        stopAfterPush = true;
        loop();
        assertThat(state.status).isEqualTo("STOPPED");
        assertThat(events).doesNotContain("start").containsSubsequence("push", "end", "clear");
        assertThat(events.stream().filter("end"::equals)).hasSize(1);
        assertThat(events.stream().filter("clear"::equals)).hasSize(1);
        verify(collector, never()).sample(anyString(), anyInt(), anyLong());
    }

    @Test void successfulLoopDoesNotRepeatNormalCleanup() throws Exception {
        confirmedFixture(List.of("WATING", "PLAYING"), false);
        startResult = successfulStart();
        sampleReady();
        assertThat(loop()).isEqualTo("OK");
        assertCleanupBeforeRecovery();
        assertThat(fixture.repo.loopsOf(state.id, fixture.game)).singleElement()
                .satisfies(loop -> assertThat(loop).containsEntry("status", "OK"));
    }

    @Test void ambiguousStartUsesPendingThenPlayingWithoutResendingStartAndKeepsOriginalFailure() throws Exception {
        confirmedFixture(List.of("WATING", "PENDING", "PLAYING"), false);
        sampleReady();
        assertThat(loop()).isEqualTo("OK");
        assertThat(events).containsSubsequence("room:WATING", "start", "room:PENDING", "room:PLAYING", "end", "clear");
        assertThat(events.stream().filter("start"::equals)).hasSize(1);
        assertThat(events.stream().filter("end"::equals)).hasSize(1);
        var steps = new PerfEvidenceRepository(fixture.jdbc).runSteps(state.id);
        assertThat(steps).anySatisfy(step -> assertThat(step).containsEntry("step", "开局").containsEntry("verdict", "FAIL"));
        assertThat(steps.stream().filter(step -> "开局状态确认".equals(step.get("step")))).hasSize(2);
        verify(collector, atLeastOnce()).sample(anyString(), eq(42), anyLong());
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"WATING", "UNKNOWN"})
    void unchangedOrUnknownRoomNeverPermitsSampling(String status) throws Exception {
        confirmedFixture(List.of("WATING", status), false);
        assertThat(loop()).isEqualTo("INVALID");
        assertThat(events.stream().filter("start"::equals)).hasSize(1);
        verify(collector, never()).sample(anyString(), anyInt(), anyLong());
        var steps = new PerfEvidenceRepository(fixture.jdbc).runSteps(state.id);
        assertThat(steps.stream().filter(step -> "开局状态确认".equals(step.get("step")))).hasSize(30);
    }

    @Test void stopDuringPendingWaitsForPlayingBeforeEndingAndNeverSamples() throws Exception {
        confirmedFixture(List.of("WATING", "PENDING", "PLAYING"), true);
        assertThat(loop()).isEqualTo("INVALID");
        assertThat(state.status).isEqualTo("STOPPED");
        assertThat(events).containsSubsequence("start", "room:PENDING", "room:PLAYING", "end", "clear");
        assertThat(events.indexOf("room:PLAYING")).isLessThan(events.indexOf("end"));
        assertThat(events.stream().filter("start"::equals)).hasSize(1);
        verify(collector, never()).sample(anyString(), anyInt(), anyLong());
        assertThat(new PerfEvidenceRepository(fixture.jdbc).runSteps(state.id))
                .anySatisfy(step -> assertThat(step).containsEntry("step", "收尾前状态确认"));
    }

    @Test void oldPlayingRoomCannotBeMistakenForANewSuccessfulStart() throws Exception {
        confirmedFixture(List.of("PLAYING"), false);
        assertThat(loop()).isEqualTo("INVALID");
        assertThat(events).doesNotContain("start");
        verify(collector, never()).sample(anyString(), anyInt(), anyLong());
    }

    @Test void stopOnFirstUnknownStillWaitsForPendingStartToSettleBeforeCleanup() throws Exception {
        confirmedFixture(List.of("WATING", "UNKNOWN", "PENDING", "PLAYING"), false);
        stopOnRoomStatus = "UNKNOWN";
        assertThat(loop()).isEqualTo("INVALID");
        assertThat(state.status).isEqualTo("STOPPED");
        assertThat(events).containsSubsequence("start", "room:UNKNOWN", "room:PENDING", "room:PLAYING", "end", "clear");
        assertThat(events.stream().filter("start"::equals)).hasSize(1);
        assertThat(events.indexOf("room:PLAYING")).isLessThan(events.indexOf("end"));
        verify(collector, never()).sample(anyString(), anyInt(), anyLong());
    }

    @Test void networkTimeoutWaitsForPendingThenPlayingBeforeCleanupWithoutConsumingQuota() throws Exception {
        confirmedFixture(List.of("WATING", "PENDING", "PLAYING"), false);
        startResult = result(ApiExec.ERROR, null, "HttpTimeoutException");
        assertThat(loop()).isEqualTo("ENV_FAILURE");
        assertThat(events).containsSubsequence("start", "room:PENDING", "room:PLAYING", "end", "clear");
        assertThat(events.stream().filter("start"::equals)).hasSize(1);
        assertThat(fixture.repo.countLoops(state.id, fixture.game)).isZero();
        verify(collector, never()).sample(anyString(), anyInt(), anyLong());
    }

    ApiExec successfulStart() {
        var e=startResult;
        return new ApiExec(e.id(),e.batchId(),e.caseId(),e.caseName(),e.roundNo(),e.seq(),e.method(),e.url(),200,"0",e.codeMeaning(),"PASS",null,e.elapsedMs(),
                "{\"ret_code\":0}",e.respHeaders(),e.reqHeaders(),e.reqBody(),null,e.ts(),e.assertsResult(),e.metadata());
    }
    @Test void zeroAcknowledgementWithoutAppliedStartCannotProduceAnOkLoop() throws Exception {
        confirmedFixture(List.of("WATING"), false); startResult=successfulStart();
        assertThat(loop()).isEqualTo("INVALID");
        verify(collector,never()).sample(anyString(),anyInt(),anyLong());
        assertThat(events.stream().filter("start"::equals)).hasSize(1);
    }
    @Test void stoppingAfterOneSampleRetainsEvidenceButDoesNotConsumeCompleteLoopQuota() throws Exception {
        confirmedFixture(List.of("WATING","PLAYING"),false);startResult=successfulStart();sampleReady();
        when(fixture.adb.logcatSnapshot("fake")).thenReturn(new AdbClient.ExecResult(0,"boundary",""));
        when(collector.sample(anyString(),eq(42),anyLong())).thenAnswer(call->{
            fixture.service.stop(state.id);
            return new PerfCollector.Sample(1700000000000L,1024,2048,3.0,10,null,null,8,100,200,300,100,100,224);
        });
        assertThat(loop()).isEqualTo("INVALID");
        assertThat(fixture.repo.countLoops(state.id,fixture.game)).isZero();
        assertThat(fixture.repo.loopsOf(state.id,fixture.game)).singleElement().satisfies(row->{
            assertThat(row).containsEntry("status","INTERRUPTED");
            assertThat(fixture.repo.samplesOf(((Number)row.get("id")).longValue())).hasSize(1);
        });
    }
    @Test void failedTrimCommandNeverCreatesTrimmedBaseline() throws Exception {
        fixture.repo.putSetting(PerfRepository.SETTING_PERF_TRIM_BASELINE,"true");
        when(fixture.adb.shell(anyString(),contains("send-trim-memory"),anyLong())).thenReturn(new AdbClient.ExecResult(1,"","fixture failed"));
        Method method=PerfRunService.class.getDeclaredMethod("collectTrimmedBaseline",PerfRunService.PerfRunState.class,Integer.class,long.class);
        method.setAccessible(true);invokeWorker(method,state,42,999L);
        verify(collector,never()).sample(anyString(),anyInt());
        verify(collector,never()).sample(anyString(),anyInt(),anyLong());
    }

    void sampleReady() {
        fixture.repo.putSetting(PerfRepository.SETTING_AI_END_KEYWORD, "fixture-game-ended");
        fixture.repo.putSetting(PerfRepository.SETTING_PERF_TRIM_BASELINE, "false");
        when(fixture.adb.logcatSnapshot("fake")).thenReturn(
                new AdbClient.ExecResult(0, "boundary", ""),
                new AdbClient.ExecResult(0, "boundary\nfixture-game-ended", ""));
        when(collector.probeProcess(anyString(), anyString(), eq(42), anyLong()))
                .thenReturn(new PerfCollector.ProcessProbe("PRESENT"));
        when(collector.sample(anyString(), eq(42), anyLong())).thenReturn(new PerfCollector.Sample(
                1_700_000_000_000L, 1024, 2048, 3.0, 10, null, null, 8,
                100, 200, 300, 100, 100, 224));
    }

    void confirmedFixture(List<String> statuses, boolean stopOnPending) {
        stopOnRoomStatus = stopOnPending ? "PENDING" : null;
        String url = "http://127.0.0.1:18799/v1/app/server/push_event";
        String body = "{\"mg_id\":\"fictional-mg\",\"app_id\":\"fictional-app\",\"event\":\"game_start\",\"timestamp\":1,\"data\":{\"room_id\":\"fictional-room\"}}";
        var old = fixture.cases.get(2L);
        fixture.cases.put(2L, new ApiSpec(2L, old.name(), "POST", url, "{}", body,
                null, "200", "0", 1000, false, true, null, null));
        startResult = PerfStartConfirmationTest.start(url, body, "100500", "POST", "[]");
        var pending = new ArrayDeque<>(statuses);
        doAnswer(call -> {
            ApiSpec spec = call.getArgument(0);
            if (spec.id() == 2 && spec.body().contains("\"event\":\"room_info\"")) {
                assertThat(spec.timeoutOrDefault()).isLessThanOrEqualTo(2000);
                String status = pending.size() > 1 ? pending.removeFirst() : pending.peekFirst();
                events.add("room:" + status);
                if (status.equals(stopOnRoomStatus)) fixture.service.stop(state.id);
                String response = "UNKNOWN".equals(status) ? "{\"ret_code\":0,\"data\":{}}"
                        : "{\"ret_code\":0,\"data\":{\"status\":\"" + status + "\"}}";
                return PerfStartConfirmationTest.response("PASS", 200, response);
            }
            if (spec.id() == 1) { pushed = true; events.add("push"); }
            else if (spec.id() == 2) { events.add("start"); return startResult; }
            else if (spec.id() == 3) events.add("end");
            else if (spec.id() == 4) events.add(pushed ? "clear" : "pre-clear");
            return result(ApiExec.PASS, "0", null);
        }).when(fixture.runner).execute(any(), anyMap(), isNull(), eq(0), eq(0));
    }

    String loop() throws Exception {
        Method method = PerfRunService.class.getDeclaredMethod("runAiRoomLoop", PerfRunService.PerfRunState.class,
                long.class, String.class, int.class, int.class);
        method.setAccessible(true);
        return String.valueOf(invokeWorker(method, state, fixture.game, "fictional game", 1, 20));
    }

    void assertCleanupBeforeRecovery() {
        assertThat(events).containsSubsequence("push", "start", "end", "clear", "recovery-ui");
        assertThat(events.stream().filter("end"::equals)).hasSize(1);
        assertThat(events.stream().filter("clear"::equals)).hasSize(1);
        assertThat(events.indexOf("end")).isLessThan(events.indexOf("recovery-ui"));
    }

    Object invokeWorker(Method method, Object... args) throws Exception {
        var result = new CompletableFuture<Object>();
        // Only this isolated worker is interrupted: mock ADB/API cannot touch a device or server.
        // The production sleep helper preserves the flag, allowing fixed UI delays to be skipped.
        Thread worker = Thread.ofPlatform().start(() -> {
            Thread.currentThread().interrupt();
            try { result.complete(method.invoke(fixture.service, args)); }
            catch (InvocationTargetException failure) { result.completeExceptionally(failure.getCause()); }
            catch (Exception failure) { result.completeExceptionally(failure); }
            finally { Thread.interrupted(); }
        });
        try { return result.get(10, TimeUnit.SECONDS); }
        finally { worker.interrupt(); worker.join(3000); assertThat(worker.isAlive()).isFalse(); }
    }

    static Field field(String name) throws Exception {
        var field = PerfRunService.class.getDeclaredField(name); field.setAccessible(true); return field;
    }

    static ApiExec result(String verdict, String code, String error) {
        return new ApiExec(null, null, 2L, "fictional case", 1, 1, "POST", "http://127.0.0.1/fake",
                code == null ? null : 200, code, "fictional", verdict,
                code == null ? "fictional network timeout" : "返回码 " + code, 1L,
                "{}", "{}", "{}", "{}", error, "2026-10-23T00:00:00Z", "[]", "{}");
    }
}
