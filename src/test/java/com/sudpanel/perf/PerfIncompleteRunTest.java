package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PerfIncompleteRunTest {
    @TempDir Path dir;

    @Test void consecutiveInvalidLoopsDoNotTurnAnUnfinishedRunIntoCompleted() throws Exception {
        var fixture = new PerfFailedStartCleanupTest(); fixture.dir = dir; fixture.setup();
        var method = PerfRunService.class.getDeclaredMethod("runAll", PerfRunService.PerfRunState.class,
                int.class, int.class, long.class);
        method.setAccessible(true);
        fixture.invokeWorker(method, fixture.state, 10, 20, 1L);
        assertThat(fixture.fixture.repo.loopsOf(fixture.state.id, fixture.fixture.game)).hasSize(3)
                .allSatisfy(loop -> assertThat(loop).containsEntry("status", "INVALID"));
        assertThat(fixture.fixture.repo.getRun(fixture.state.id)).containsEntry("status", "ABORTED");
        assertThat(fixture.state.status).isEqualTo("ABORTED");
        assertThat(fixture.state.message).doesNotContain("全部游戏完成");
    }

    @Test void aSinglePlannedInvalidLoopIsNotReportedAsACompletedMeasurement() throws Exception {
        var fixture = new PerfFailedStartCleanupTest(); fixture.dir = dir; fixture.setup();
        var method = PerfRunService.class.getDeclaredMethod("runAll", PerfRunService.PerfRunState.class,
                int.class, int.class, long.class);
        method.setAccessible(true);
        fixture.invokeWorker(method, fixture.state, 1, 20, 1L);
        assertThat(fixture.fixture.repo.loopsOf(fixture.state.id, fixture.fixture.game)).singleElement()
                .satisfies(loop -> assertThat(loop).containsEntry("status", "INVALID"));
        assertThat(fixture.state.status).isEqualTo("ABORTED");
        assertThat(fixture.fixture.repo.getRun(fixture.state.id)).containsEntry("status", "ABORTED");
    }

    @Test void finishingTwoRemainingInvalidLoopsDoesNotHideThreeEarlierInvalidLoops() throws Exception {
        var fixture = new PerfFailedStartCleanupTest(); fixture.dir = dir; fixture.setup();
        for (int number = 1; number <= 3; number++) {
            long loop = fixture.fixture.repo.insertLoop(fixture.state.id, fixture.fixture.game, number);
            fixture.fixture.jdbc.update("UPDATE perf_loop SET status='INVALID',invalid_reason='fictional previous failure' WHERE id=?", loop);
        }
        var method = PerfRunService.class.getDeclaredMethod("runAll", PerfRunService.PerfRunState.class,
                int.class, int.class, long.class);
        method.setAccessible(true);
        // Exercise the remaining-loop execution boundary; the public resume API is covered separately.
        fixture.invokeWorker(method, fixture.state, 5, 20, 1L);
        assertThat(fixture.fixture.repo.loopsOf(fixture.state.id, fixture.fixture.game)).hasSize(5)
                .allSatisfy(loop -> assertThat(loop).containsEntry("status", "INVALID"));
        assertThat(fixture.events.stream().filter("start"::equals)).hasSize(2);
        assertThat(fixture.state.status).isEqualTo("ABORTED");
        assertThat(fixture.fixture.repo.getRun(fixture.state.id)).containsEntry("status", "ABORTED");
    }
}
