package com.sudpanel.walkthrough;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.model.Direction;
import com.sudpanel.model.JudgeMode;
import com.sudpanel.model.TestPoint;
import com.sudpanel.model.TriggerType;
import com.sudpanel.point.TestPointRepository;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.Executors;
import java.util.concurrent.CountDownLatch;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

/** Uses only a temporary SQLite database and mocked read-only log snapshots. */
class WalkthroughServiceTest {
    @TempDir Path directory;
    JdbcTemplate jdbc;
    TestPointRepository points;
    AdbClient adb;
    WalkthroughService service;
    TestPoint app, game, disabled;
    AtomicReference<String> deviceLog;
    AtomicReference<Long> deviceClock;
    AtomicReference<String> deviceBoot;

    @BeforeEach void setup() {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + directory.resolve("walk.db")));
        points = new TestPointRepository(jdbc);
        app = points.insert(point(Direction.APPTOMG, "walk_app", "fixture_app", true));
        game = points.insert(point(Direction.MGTOAPP, "walk_game", "fixture_game", true));
        disabled = points.insert(point(Direction.MGTOAPP, "walk_disabled", "fixture_disabled", false));
        adb = mock(AdbClient.class);
        deviceLog = new AtomicReference<>("1761386400.001000  11  11 I Fixture: before\n");
        deviceClock = new AtomicReference<>(1761386400500000L);
        deviceBoot = new AtomicReference<>("00000000-0000-0000-0000-000000000001");
        when(adb.raw(anyList())).thenAnswer(invocation -> new AdbClient.ExecResult(0, deviceLog.get(), ""));
        when(adb.shell(anyString(), eq(WalkthroughLogWindow.CLOCK_COMMAND), eq(10L))).thenAnswer(invocation -> {
            long micros = deviceClock.get();
            return new AdbClient.ExecResult(0, String.format(java.util.Locale.ROOT, "%d.%06d\n%d.%06d 0.00\n%s\n",
                    micros / 1000000, micros % 1000000, (micros - 1761386400000000L) / 1000000 + 10000,
                    micros % 1000000, deviceBoot.get()), "");
        });
        service = fresh();
    }

    private WalkthroughService fresh() { return new WalkthroughService(jdbc, points, adb, new ObjectMapper()); }
    private TestPoint point(Direction direction, String group, String state, boolean enabled) {
        return new TestPoint(null, direction, group, 1, state, state, "fixture " + state,
                "{\"type\":\"object\",\"properties\":{\"isIn\":{\"type\":\"boolean\"}}}",
                TriggerType.AUTO, state, "fixture precondition", JudgeMode.AUTO, true, enabled, 2);
    }
    private WalkthroughService.WalkRun start(Long... ids) { return startOn("fixture-device", ids); }
    private WalkthroughService.WalkRun startOn(String device, Long... ids) {
        return service.start(new WalkthroughService.StartRequest(device, List.of(ids),
                "fixture game", "fixture version", "fixture environment", "fixture note", null));
    }
    private WalkthroughService.ActionRequest action(WalkthroughService.WalkRun run, String result) {
        return new WalkthroughService.ActionRequest(run.current() == null ? null : run.current().id(),
                run.revision(), "fixture judgement", result);
    }
    private WalkthroughService.WalkRun capture(WalkthroughService.WalkRun run, String line) {
        deviceLog.set(deviceLog.get() + line + "\n");
        var time = java.util.regex.Pattern.compile("^(\\d+\\.\\d+)").matcher(line);
        if (time.find()) deviceClock.updateAndGet(old -> Math.max(old, new java.math.BigDecimal(time.group(1)).movePointRight(6).longValueExact() + 100000));
        return service.capture(run.id(), action(run, null));
    }

    @Test void mixedDirectionsFollowExplicitOrderAndNeverOperateTheDevice() {
        var run = start(game.id(), app.id());
        assertThat(run.points()).extracting(TestPoint::id).containsExactly(game.id(), app.id());
        assertThat(run.current().id()).isEqualTo(game.id());
        assertThat(run.done()).isZero();
        var captured = capture(run, "1761386401.001000  11  11 I Fixture: fixture_game {\"isIn\":true}");
        assertThat(captured.index()).isZero();
        assertThat(captured.done()).isZero();
        assertThat(captured.total()).isEqualTo(2);
        var advanced = service.judge(run.id(), action(captured, "PASS"));
        assertThat(advanced.current().id()).isEqualTo(app.id());
        assertThat(advanced.done()).isEqualTo(1);
        assertThat(advanced.status()).isEqualTo("RUNNING");
        var done = service.skip(run.id(), action(advanced, null));
        assertThat(done.status()).isEqualTo("COMPLETED");
        assertThat(done.current()).isNull();
        assertThat(done.done()).isEqualTo(2);
        assertThat(done.results()).extracting(WalkthroughService.WalkResult::result).containsExactly("PASS", "SKIP");
        assertThat(mockingDetails(adb).getInvocations()).allSatisfy(invocation ->
                assertThat(invocation.getMethod().getName()).isIn("raw", "shell"));
    }

    @Test void revisionAndPointIdentityRejectDuplicateAndDelayedActions() {
        var initial = start(app.id(), game.id());
        var captured = capture(initial, "1761386401.001000  11  11 I Fixture: fixture_app {}");
        assertThatThrownBy(() -> service.judge(initial.id(), action(initial, "PASS"))).isInstanceOf(RuntimeException.class);
        assertThat(service.get(initial.id()).results()).isEmpty();
        var next = service.judge(initial.id(), action(captured, "FAIL"));
        assertThatThrownBy(() -> service.judge(initial.id(), action(captured, "PASS"))).isInstanceOf(RuntimeException.class);
        var wrongPoint = new WalkthroughService.ActionRequest(app.id(), next.revision(), "late", "PASS");
        assertThatThrownBy(() -> service.judge(initial.id(), wrongPoint)).isInstanceOf(RuntimeException.class);
        var latest = service.get(initial.id());
        assertThat(latest.current().id()).isEqualTo(game.id());
        assertThat(latest.results()).hasSize(1);
        assertThat(latest.results().getFirst().result()).isEqualTo("FAIL");
    }

    @Test void recaptureRetainsEachAttemptAndJudgementUsesLatestEvidence() {
        var run = start(app.id());
        var first = capture(run, "1761386401.001000  11  11 I Fixture: fixture_app {\"isIn\":false}");
        var second = capture(first, "1761386402.001000  11  11 I Fixture: fixture_app {\"isIn\":true}");
        assertThat(second.attempts()).hasSize(2);
        assertThat(second.attempts().get(0).log()).contains("false");
        assertThat(second.attempts().get(1).log()).contains("true");
        assertThat(second.index()).isZero();
        var done = service.judge(run.id(), action(second, "PASS"));
        assertThat(done.attempts()).hasSize(2);
        assertThat(done.results().getFirst().attemptId()).isEqualTo(second.attempts().getLast().id());
        assertThat(done.results().getFirst().log()).isEqualTo(second.pendingLog());
    }

    @Test void repeatedCaptureRecomputesThePointWindowWithoutAppendingOrAdvancingItsStart() {
        var run = start(app.id());
        var first = capture(run, "1761386401.001000  11  11 I Fixture: fixture_app {\"a\":1}");
        var second = capture(first, "1761386402.001000  11  11 I Fixture: fixture_app {\"b\":2}");
        var unchanged = service.capture(run.id(), action(second, null));
        assertThat(second.pendingLog()).hasLineCount(2).contains("\"a\":1", "\"b\":2");
        assertThat(unchanged.pendingLog()).isEqualTo(second.pendingLog());
        assertThat(unchanged.captureStartedAt()).isEqualTo(run.captureStartedAt());
        assertThat(unchanged.attempts()).extracting(WalkthroughService.WalkAttempt::hitCount).containsExactly(1, 2, 2);
    }

    @Test void lateOldTimestampAndSameMicrosecondRowsAreExcludedEvenAfterTheAnchor() {
        var run = start(app.id());
        deviceLog.set(deviceLog.get()
                + "1761386400.100000  11  11 I Fixture: fixture_app old-late\n"
                + "1761386400.500000  11  11 I Fixture: fixture_app equal-boundary\n");
        var captured = capture(run, "1761386400.500001  11  11 I Fixture: fixture_app current");
        assertThat(captured.pendingLog()).hasLineCount(1).contains("current").doesNotContain("old-late", "equal-boundary");
        assertThat(captured.attempts().getLast().warning()).isNull();
        // Deliberately historical device date differs from the host clock; only device time governs inclusion.
        assertThat(captured.captureStartedAt()).isEqualTo("2025-10-25T10:00:00.500Z");
    }

    @Test void emptyBufferStillHasADeviceTimeLowerBound() {
        deviceLog.set("");
        var run = start(app.id());
        var old = capture(run, "1761386400.001000  11  11 I Fixture: fixture_app before-point");
        assertThat(old.pendingLog()).isEmpty();
        assertThat(old.attempts().getLast().hitCount()).isZero();
        assertThat(old.attempts().getLast().warning()).isNull();
    }

    @Test void nextPointWithSameKeywordCannotReusePreviousPointLog() {
        var sameKeyword = points.insert(point(Direction.MGTOAPP, "another_group", "fixture_app", true));
        var first = capture(start(app.id(), sameKeyword.id()), "1761386401.001000  11  11 I Fixture: fixture_app previous-point");
        var next = service.judge(first.id(), action(first, "PASS"));
        var captured = service.capture(next.id(), action(next, null));
        assertThat(captured.pendingLog()).isEmpty();
        assertThat(captured.attempts().getLast().hitCount()).isZero();
        assertThat(captured.captureStartedAt()).isNotEqualTo(first.captureStartedAt());
    }

    @Test void clockRollbackReplacesOldEvidenceWithAnExplicitWarningAndBlocksPass() {
        var run = capture(start(app.id()), "1761386401.001000  11  11 I Fixture: fixture_app previous");
        deviceClock.set(1761386400100000L);
        var failed = service.capture(run.id(), action(run, null));
        assertThat(failed.pendingLog()).isEmpty();
        assertThat(failed.attempts().getLast().warning()).contains("时钟");
        assertThatThrownBy(() -> service.judge(run.id(), action(failed, "PASS"))).isInstanceOf(RuntimeException.class);
        assertThat(failed.attempts().getFirst().log()).contains("previous");
    }

    @Test void deviceRebootRequiresARebuiltBoundaryAndCannotReuseOldAttempt() {
        var run = capture(start(app.id()), "1761386401.001000  11  11 I Fixture: fixture_app previous");
        deviceBoot.set("00000000-0000-0000-0000-000000000002");
        var failed = service.capture(run.id(), action(run, null));
        assertThat(failed.pendingLog()).isEmpty();
        assertThat(failed.attempts().getLast().warning()).contains("重启");
        assertThatThrownBy(() -> service.judge(run.id(), action(failed, "PASS"))).isInstanceOf(RuntimeException.class);
        var repeated = capture(failed, "1761386402.001000  11  11 I Fixture: fixture_app repeated");
        assertThat(repeated.pendingLog()).contains("repeated").doesNotContain("previous");
        assertThat(repeated.attempts().getLast().warning()).isNull();
    }

    @Test void legacyBoundaryRequiresReestablishmentInsteadOfAssumingHostTime() {
        var run = start(app.id());
        jdbc.update("UPDATE walkthrough_run SET baseline=? WHERE id=?", "legacy-text-anchor", run.id());
        var captured = capture(run, "1761386401.001000  11  11 I Fixture: fixture_app old-boundary");
        assertThat(captured.pendingLog()).isEmpty();
        assertThat(captured.attempts().getLast().warning()).contains("设备时间起点");
        assertThatThrownBy(() -> service.judge(run.id(), action(captured, "PASS"))).isInstanceOf(RuntimeException.class);
    }

    @Test void unsupportedEpochOrUnavailableClockCannotPretendToFilterByTime() {
        var run = start(app.id());
        deviceLog.set(deviceLog.get() + "10-25 10:00:01.001 I Fixture: fixture_app unsupported\n");
        var unknown = service.capture(run.id(), action(run, null));
        assertThat(unknown.pendingLog()).isEmpty();
        assertThat(unknown.attempts().getLast().warning()).contains("epoch");
        assertThatThrownBy(() -> service.judge(run.id(), action(unknown, "PASS"))).isInstanceOf(RuntimeException.class);
        when(adb.shell(anyString(), eq(WalkthroughLogWindow.CLOCK_COMMAND), eq(10L))).thenReturn(new AdbClient.ExecResult(1, "", "denied"));
        var unavailable = service.capture(run.id(), action(unknown, null));
        assertThat(unavailable.attempts().getLast().warning()).contains("设备时间");
        assertThat(unavailable.captureEndedAt()).isNull();
    }

    @Test void clockJumpDuringReadingDoesNotCreateUsableStart() {
        when(adb.shell(anyString(), eq(WalkthroughLogWindow.CLOCK_COMMAND), eq(10L))).thenReturn(
                new AdbClient.ExecResult(0, "1761386400.500000\n10000.500000 0.00\n00000000-0000-0000-0000-000000000001", ""),
                new AdbClient.ExecResult(0, "1761386500.500000\n10000.600000 0.00\n00000000-0000-0000-0000-000000000001", ""));
        var run = start(app.id());
        assertThat(run.status()).isEqualTo("PAUSED");
        assertThat(run.notice()).contains("时钟");
        assertThat(run.captureStartedAt()).isNull();
    }

    @Test void ambiguousSourceAnchorIsNotResolvedByTimestampAlone() {
        var run = start(app.id());
        deviceLog.set(deviceLog.get() + deviceLog.get());
        var captured = capture(run, "1761386401.001000  11  11 I Fixture: fixture_app current");
        assertThat(captured.pendingLog()).isEmpty();
        assertThat(captured.attempts().getLast().warning()).contains("歧义");
    }

    @Test void activeRunOwnsOnlyItsDeviceAndReleasesItAfterStop() {
        var first = start(app.id());
        assertThatThrownBy(() -> start(game.id())).isInstanceOf(RuntimeException.class);
        var independent = startOn("other-fixture-device", game.id());
        assertThat(independent.status()).isEqualTo("RUNNING");
        var stopped = service.stop(first.id(), action(first, null));
        assertThat(stopped.status()).isEqualTo("STOPPED");
        assertThat(start(app.id()).status()).isEqualTo("RUNNING");
        assertThat(service.get(independent.id()).status()).isEqualTo("RUNNING");
    }

    @Test void editingOrDeletingPointDoesNotRewriteRunSnapshotOrCompletedResult() {
        var run = start(app.id(), game.id());
        points.updateMg(app.id(), "changed-state", "changed-note", "changed-name");
        points.delete(game.id());
        var frozen = service.get(run.id());
        assertThat(frozen.points()).isEqualTo(run.points());
        assertThat(frozen.current().stateName()).isEqualTo("fixture_app");
        var captured = capture(frozen, "1761386401.001000  11  11 I Fixture: fixture_app {}");
        var advanced = service.judge(run.id(), action(captured, "PASS"));
        assertThat(advanced.results().getFirst().point()).isEqualTo(app);
        assertThat(advanced.current()).isEqualTo(game);
    }

    @Test void restartPausesActiveRunAndRestoresEvidenceBeforeExplicitResume() {
        var run = capture(start(app.id(), game.id()), "1761386401.001000  11  11 I Fixture: fixture_app {}");
        service = fresh();
        var restored = service.get(run.id());
        assertThat(restored.status()).isEqualTo("PAUSED");
        assertThat(restored.current()).isEqualTo(run.current());
        assertThat(restored.pendingLog()).isEqualTo(run.pendingLog());
        assertThat(restored.attempts()).isEqualTo(run.attempts());
        assertThat(restored.results()).isEmpty();
        var resumed = service.resume(run.id(), action(restored, null));
        assertThat(resumed.status()).isEqualTo("RUNNING");
        // Rebuilding the boundary after a restart must not present the earlier operation as new evidence.
        assertThat(resumed.pendingLog()).isNull();
        assertThat(resumed.attempts()).isEqualTo(run.attempts());
        var recollected = capture(resumed, "1761386402.001000  11  11 I Fixture: fixture_app {\"repeated\":true}");
        var judged = service.judge(run.id(), action(recollected, "PASS"));
        assertThat(judged.done()).isEqualTo(1);
        assertThat(judged.current().id()).isEqualTo(game.id());
    }

    @Test void pauseRequiresExplicitResumeAndCompletedRunSurvivesRestart() {
        var run = start(app.id());
        var paused = service.pause(run.id(), action(run, null));
        assertThat(paused.status()).isEqualTo("PAUSED");
        assertThatThrownBy(() -> service.capture(run.id(), action(paused, null))).isInstanceOf(RuntimeException.class);
        var resumed = service.resume(run.id(), action(paused, null));
        var captured = capture(resumed, "1761386401.001000  11  11 I Fixture: fixture_app {}");
        var done = service.judge(run.id(), action(captured, "FAIL"));
        service = fresh();
        assertThat(service.get(run.id())).isEqualTo(done);
        assertThat(service.list()).anyMatch(item -> item.id() == run.id());
    }

    @Test void invalidSelectionsAndResultsDoNotCreateOrAdvanceRun() {
        assertThatThrownBy(() -> start()).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> start(999999L)).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> start(disabled.id())).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(() -> start(app.id(), app.id())).isInstanceOf(RuntimeException.class);
        assertThat(service.list()).isEmpty();
        var run = capture(start(app.id()), "1761386401.001000  11  11 I Fixture: fixture_app {}");
        assertThatThrownBy(() -> service.judge(run.id(), action(run, "UNKNOWN"))).isInstanceOf(RuntimeException.class);
        assertThat(service.get(run.id()).results()).isEmpty();
    }

    @Test void logBufferLossIsVisibleAndNeverClearsDeviceLogs() {
        var run = start(app.id());
        deviceLog.set("1761386403.001000  11  11 I Fixture: fixture_app {\"isIn\":true}\n");
        var captured = service.capture(run.id(), action(run, null));
        assertThat(captured.attempts().getFirst().warning()).isNotBlank();
        assertThat(captured.pendingLog()).isEmpty();
        var afterRebuilding = capture(captured, "1761386404.001000  11  11 I Fixture: fixture_app {\"confirmed\":true}");
        assertThat(afterRebuilding.attempts().getLast().warning()).isNull();
        assertThat(afterRebuilding.pendingLog()).contains("confirmed").doesNotContain("1761386403.001000");
        verify(adb, never()).logcatClear(anyString());
        verify(adb, never()).tap(anyString(), anyInt(), anyInt());
        assertThat(mockingDetails(adb).getInvocations()).filteredOn(invocation -> invocation.getMethod().getName().equals("shell"))
                .allSatisfy(invocation -> assertThat(invocation.getArgument(1, String.class)).isEqualTo(WalkthroughLogWindow.CLOCK_COMMAND));
    }

    @Test void failedAdbSnapshotIsNotPresentedAsSuccessfulEmptyEvidence() {
        var run = start(app.id());
        when(adb.raw(anyList())).thenReturn(new AdbClient.ExecResult(1, "1761386401.001000  11  11 I Fixture: fixture_app partial-output", "fixture disconnected"));
        var captured = service.capture(run.id(), action(run, null));
        assertThat(captured.attempts().getLast().warning()).isNotBlank();
        assertThat(captured.pendingLog()).isEmpty();
        assertThat(captured.done()).isZero();
        assertThat(captured.results()).isEmpty();
        assertThatThrownBy(() -> service.judge(run.id(), action(captured, "PASS"))).isInstanceOf(RuntimeException.class);
        assertThat(service.get(run.id()).results()).isEmpty();
    }

    @Test void legacyResultsStayUntouchedAndNoFiftyRunRetentionDeletesUnifiedHistory() {
        jdbc.execute("CREATE TABLE test_run(id INTEGER PRIMARY KEY, direction TEXT, status TEXT, fixture TEXT)");
        jdbc.execute("CREATE TABLE test_result(id INTEGER PRIMARY KEY, run_id INTEGER, fixture TEXT)");
        jdbc.update("INSERT INTO test_run VALUES(9001,'MGTOAPP','COMPLETED','legacy-run')");
        jdbc.update("INSERT INTO test_result VALUES(9002,9001,'legacy-result')");
        var beforeRuns = jdbc.queryForList("SELECT * FROM test_run");
        var beforeResults = jdbc.queryForList("SELECT * FROM test_result");
        for (int index = 0; index < 55; index++) {
            var run = start(app.id());
            service.skip(run.id(), action(run, null));
        }
        assertThat(jdbc.queryForList("SELECT * FROM test_run")).isEqualTo(beforeRuns);
        assertThat(jdbc.queryForList("SELECT * FROM test_result")).isEqualTo(beforeResults);
        assertThat(service.list()).hasSize(55);
    }

    @Test void databaseFailureDuringCaptureDoesNotLosePreviousEvidenceOrLeaveOrphanAttempt() {
        var run = capture(start(app.id()), "1761386401.001000  11  11 I Fixture: fixture_app {\"first\":true}");
        int attemptsBefore = jdbc.queryForObject("SELECT COUNT(*) FROM walkthrough_attempt", Integer.class);
        jdbc.execute("CREATE TRIGGER reject_walk_write BEFORE UPDATE ON walkthrough_run BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END");
        assertThatThrownBy(() -> capture(run, "1761386402.001000  11  11 I Fixture: fixture_app {\"second\":true}"))
                .isInstanceOf(RuntimeException.class);
        jdbc.execute("DROP TRIGGER reject_walk_write");
        var preserved = service.get(run.id());
        assertThat(preserved.revision()).isEqualTo(run.revision());
        assertThat(preserved.pendingLog()).isEqualTo(run.pendingLog());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM walkthrough_attempt", Integer.class)).isEqualTo(attemptsBefore);
        assertThat(preserved.results()).isEmpty();
    }

    @Test void emptyInitialLogBufferSupportsCaptureAndCompletingTheLastPoint() {
        deviceLog.set("");
        var run = start(app.id());
        var captured = capture(run, "1761386401.001000  11  11 I Fixture: fixture_app {}");
        assertThat(captured.attempts().getFirst().warning()).isNull();
        assertThat(captured.pendingLog()).contains("fixture_app");
        assertThat(service.judge(run.id(), action(captured, "PASS")).status()).isEqualTo("COMPLETED");
    }

    @Test void concurrentJudgementsWithTheSameRevisionAdvanceExactlyOnce() throws Exception {
        var run = capture(start(app.id(), game.id()), "1761386401.001000  11  11 I Fixture: fixture_app {}");
        try (var workers = Executors.newFixedThreadPool(2)) {
            var ready = new CountDownLatch(2);
            var go = new CountDownLatch(1);
            java.util.concurrent.Callable<Boolean> judge = () -> {
                ready.countDown(); go.await();
                try { service.judge(run.id(), action(run, "PASS")); return true; }
                catch (org.springframework.web.server.ResponseStatusException stale) {
                    assertThat(stale.getStatusCode().value()).isEqualTo(409); return false;
                }
            };
            var one = workers.submit(judge); var two = workers.submit(judge);
            assertThat(ready.await(5, java.util.concurrent.TimeUnit.SECONDS)).isTrue(); go.countDown();
            assertThat(List.of(one.get(), two.get())).containsExactlyInAnyOrder(true, false);
        }
        assertThat(service.get(run.id()).done()).isEqualTo(1);
        assertThat(service.get(run.id()).current().id()).isEqualTo(game.id());
    }

    @Test void bothDirectionsCanBeManagedAsManualPointsWithoutRewritingRunSnapshots() {
        for (Direction direction : Direction.values()) {
            var created = service.createPoint(point(direction, "managed_" + direction, "created_" + direction, true));
            assertThat(created.triggerType()).isEqualTo(TriggerType.MANUAL);
            assertThat(created.judgeMode()).isEqualTo(JudgeMode.MANUAL);
            assertThat(created.autoPass()).isFalse();
            var run = startOn("managed_" + direction, created.id());
            var changed = service.updatePoint(created.id(), point(direction, "managed_" + direction, "edited_" + direction, true));
            assertThat(changed.seq()).isEqualTo(created.seq());
            assertThat(changed.resourceKey()).isEqualTo(created.resourceKey());
            assertThat(changed.tapCount()).isEqualTo(created.tapCount());
            assertThat(changed.triggerType()).isEqualTo(TriggerType.MANUAL);
            assertThat(changed.judgeMode()).isEqualTo(JudgeMode.MANUAL);
            assertThat(changed.stateName()).startsWith("edited_");
            service.deletePoint(created.id());
            assertThat(service.pointList(true)).noneMatch(point -> point.id().equals(created.id()));
            assertThat(service.get(run.id()).current()).isEqualTo(created);
        }
    }

    @Test void editingLegacyAutomaticPointPreservesCompatibilityExecutionDefinitionAndFreeTextSchema() {
        var legacy = new TestPoint(app.id(), app.direction(), app.group(), app.seq(), app.stateName(), app.resourceKey(),
                app.description(), "isIn=true；请观察游戏实际表现", app.triggerType(), app.keyword(), app.prompt(),
                app.judgeMode(), app.autoPass(), app.enabled(), app.tapCount());
        points.update(legacy);
        var edited = new TestPoint(legacy.id(), legacy.direction(), legacy.group(), legacy.seq(), legacy.stateName(), "client-should-not-change-resource",
                "renamed legacy point", legacy.dataSchema(), TriggerType.MANUAL, legacy.keyword(), "edited prompt",
                JudgeMode.MANUAL, false, legacy.enabled(), 1);
        var saved = service.updatePoint(app.id(), edited);
        assertThat(saved.description()).isEqualTo("renamed legacy point");
        assertThat(saved.dataSchema()).isEqualTo(legacy.dataSchema());
        assertThat(saved.triggerType()).isEqualTo(legacy.triggerType());
        assertThat(saved.judgeMode()).isEqualTo(legacy.judgeMode());
        assertThat(saved.autoPass()).isEqualTo(legacy.autoPass());
        assertThat(saved.resourceKey()).isEqualTo(legacy.resourceKey());
        assertThat(saved.tapCount()).isEqualTo(legacy.tapCount());
    }

    @Test void controllerRejectsMissingRevisionAndStaleMutationWithoutChangingProgress() throws Exception {
        var run = start(app.id());
        var mvc = org.springframework.test.web.servlet.setup.MockMvcBuilders.standaloneSetup(new WalkthroughController(service))
                .setControllerAdvice(new com.sudpanel.web.GlobalExceptionHandler()).build();
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/api/walkthrough/runs/{id}/capture", run.id())
                        .contentType("application/json").content("{\"expectedPointId\":" + app.id() + "}"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isBadRequest());
        var captured = capture(run, "1761386401.001000  11  11 I Fixture: fixture_app {}");
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/api/walkthrough/runs/{id}/judge", run.id())
                        .contentType("application/json").content("{\"expectedPointId\":" + app.id() + ",\"expectedRevision\":0,\"result\":\"PASS\"}"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isConflict());
        assertThat(service.get(run.id()).revision()).isEqualTo(captured.revision());
        assertThat(service.get(run.id()).done()).isZero();
    }

    @Test void exportedReportEscapesHtmlAndCsvFormulaFromNotesAndDeviceEvidence() {
        var run = service.start(new WalkthroughService.StartRequest("export-fixture", List.of(app.id()),
                "<script>fixture()</script>", "version", "environment", "<img src=x onerror=fixture()>", null));
        var captured = capture(run, "1761386401.001000  11  11 I Fixture: fixture_app <script>evidence()</script>");
        var done = service.judge(run.id(), new WalkthroughService.ActionRequest(app.id(), captured.revision(), "=1+1,\"note\"", "PASS"));
        var controller = new WalkthroughController(service);
        var report = controller.report(done.id());
        assertThat(report.getBody()).contains("&lt;script&gt;fixture()&lt;/script&gt;", "&lt;script&gt;evidence()&lt;/script&gt;")
                .doesNotContain("<script>", "<img src=x");
        assertThat(report.getHeaders().getFirst("Content-Security-Policy")).contains("default-src 'none'");
        var csv = controller.export(done.id());
        assertThat(csv.getBody()).startsWith("\ufeff方向").contains("\"'=1+1,\"\"note\"\"\"");
        assertThat(csv.getHeaders().getFirst("Cache-Control")).isEqualTo("no-store");
    }

    @Test void mixedDirectionConfigurationsPersistInOrderWithoutAdbOrChangesToLegacyConfigurations() {
        jdbc.execute("CREATE TABLE test_config(id INTEGER PRIMARY KEY, direction TEXT, name TEXT, fixture TEXT)");
        jdbc.update("INSERT INTO test_config VALUES(31,'APPTOMG','legacy app','keep-app')");
        jdbc.update("INSERT INTO test_config VALUES(32,'MGTOAPP','legacy game','keep-game')");
        var legacy = jdbc.queryForList("SELECT * FROM test_config ORDER BY id");
        clearInvocations(adb);
        var config = service.createConfig(new WalkthroughService.ConfigInput("  mixed fixture  ", List.of(game.id(), app.id()),
                "game", "version", "environment", "setup note"));
        assertThat(config.name()).isEqualTo("mixed fixture");
        assertThat(config.pointIds()).containsExactly(game.id(), app.id());
        service = fresh();
        assertThat(service.configs()).containsExactly(config);
        var updated = service.updateConfig(config.id(), new WalkthroughService.ConfigInput("renamed fixture", List.of(app.id(), game.id()),
                "other game", "other version", "other environment", "changed note"));
        assertThat(updated.id()).isEqualTo(config.id());
        assertThat(updated.pointIds()).containsExactly(app.id(), game.id());
        assertThat(updated.gameName()).isEqualTo("other game");
        assertThat(service.list()).isEmpty();
        assertThatThrownBy(() -> service.updateConfig(config.id(), new WalkthroughService.ConfigInput("bad", List.of(app.id(), app.id()), "", "", "", "")))
                .isInstanceOf(RuntimeException.class);
        assertThat(service.configs()).containsExactly(updated);
        // A saved plan remains readable if definitions change, but must be corrected before resaving.
        points.delete(app.id());
        assertThat(service.configs().getFirst().pointIds()).containsExactly(app.id(), game.id());
        assertThatThrownBy(() -> service.updateConfig(config.id(), new WalkthroughService.ConfigInput("bad", List.of(app.id()), "", "", "", "")))
                .isInstanceOf(RuntimeException.class);
        service.deleteConfig(config.id());
        assertThat(service.configs()).isEmpty();
        assertThat(jdbc.queryForList("SELECT * FROM test_config ORDER BY id")).isEqualTo(legacy);
        verifyNoInteractions(adb);
    }
}
