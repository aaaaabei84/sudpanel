package com.sudpanel.runner;

import com.sudpanel.adb.AdbClient;
import com.sudpanel.config.AppProperties;
import com.sudpanel.filter.LogFilter;
import com.sudpanel.locator.UiLocator;
import com.sudpanel.model.*;
import com.sudpanel.perf.ButtonGroupRepository;
import com.sudpanel.point.TestPointRepository;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class RunStateRetentionTest {
    @TempDir java.nio.file.Path temporary;
    JdbcTemplate jdbc;
    RunService service;
    AdbClient adb;
    TestPointRepository points;

    @BeforeEach void setup() {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + temporary.resolve("retention.db")));
        adb = mock(AdbClient.class);
        points = mock(TestPointRepository.class);
        when(points.findEnabledByDirection(Direction.MGTOAPP)).thenReturn(List.of(new TestPoint(1L,
                Direction.MGTOAPP, "fake", 1, "fake-state", "fake-key", "fake point", "{}",
                TriggerType.MANUAL, "fake", "", JudgeMode.MANUAL, false, true, 1)));
        service = freshService();
    }

    private RunService freshService() {
        return new RunService(adb, mock(UiLocator.class), new LogFilter(), points, jdbc,
                mock(AppProperties.class), mock(ButtonGroupRepository.class));
    }
    private long start() {
        return ((Number) service.start(Direction.MGTOAPP, "fake-device", List.of(1L), null).get("runId")).longValue();
    }
    private Map<?, ?> cached() throws Exception {
        var field = RunService.class.getDeclaredField("runs"); field.setAccessible(true);
        return (Map<?, ?>) field.get(service);
    }

    @Test void completedRunsLeaveMemoryAndRemainReadableAfterRestart() throws Exception {
        long id = start();
        service.skip(id, 1L, 0L);
        assertThat(cached()).isEmpty();
        assertThat(service.current(id)).containsEntry("status", "COMPLETED").containsEntry("done", 1)
                .containsEntry("total", 1).containsEntry("current", null);
        assertThat((List<?>) service.summary(id).get("results")).hasSize(1);
        RunService restarted = freshService();
        assertThat(restarted.current(id)).isEqualTo(service.current(id));
        assertThat(restarted.summary(id)).isEqualTo(service.summary(id));
        restarted.stop(id);
        assertThat(jdbc.queryForObject("SELECT status FROM test_run WHERE id=?", String.class, id)).isEqualTo("COMPLETED");
    }

    @Test void fiftyRecordRetentionNeverDeletesAnActiveWalk() throws Exception {
        long active = start();
        for (int i = 0; i < 65; i++) { long done = start(); service.skip(done, 1L, 0L); }
        assertThat(cached()).hasSize(1);
        assertThat(cached().containsKey(active)).isTrue();
        assertThat(jdbc.queryForObject("SELECT status FROM test_run WHERE id=?", String.class, active)).isEqualTo("RUNNING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM test_run WHERE status<>'RUNNING'", Integer.class)).isEqualTo(50);
        service.skip(active, 1L, 0L);
        assertThat(cached()).isEmpty();
        assertThat(service.current(active)).containsEntry("status", "COMPLETED");
        assertThat((List<?>) service.summary(active).get("results")).hasSize(1);
    }

    @Test void manualInitializationFailureDoesNotLeaveRunningStateOrOwner() throws Exception {
        doThrow(new IllegalStateException("fake adb error")).when(adb).logcatClear(anyString());
        assertThatThrownBy(this::start).hasMessageContaining("fake adb error");
        assertThat(cached()).isEmpty();
        assertThat(service.hasExecutionOwner()).isFalse();
        assertThat(jdbc.queryForObject("SELECT status FROM test_run", String.class)).isEqualTo("ERROR");
    }
}
