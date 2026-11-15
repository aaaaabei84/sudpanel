package com.sudpanel.runner;

import com.sudpanel.adb.AdbClient;
import com.sudpanel.config.AppProperties;
import com.sudpanel.config.TestConfigRepository;
import com.sudpanel.filter.LogFilter;
import com.sudpanel.locator.UiLocator;
import com.sudpanel.model.*;
import com.sudpanel.perf.ButtonGroupRepository;
import com.sudpanel.point.TestPointRepository;
import com.sudpanel.report.ReportService;
import com.sudpanel.web.ApiController;
import com.sudpanel.web.GlobalExceptionHandler;
import java.util.List;
import java.util.concurrent.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;

class ManualWalkConcurrencyTest {
    @TempDir java.nio.file.Path temporary;
    JdbcTemplate jdbc;
    AdbClient adb;
    RunService service;
    MockMvc mvc;
    long id;

    @BeforeEach void setup() {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + temporary.resolve("walk.db")));
        adb = mock(AdbClient.class);
        when(adb.logcatDump(anyString())).thenReturn("fake-state data");
        TestPointRepository points = mock(TestPointRepository.class);
        when(points.findEnabledByDirection(Direction.MGTOAPP)).thenReturn(List.of(point(1), point(2), point(3)));
        service = new RunService(adb, mock(UiLocator.class), new LogFilter(), points, jdbc,
                mock(AppProperties.class), mock(ButtonGroupRepository.class));
        mvc = MockMvcBuilders.standaloneSetup(new ApiController(adb, points, service,
                mock(ReportService.class), mock(TestConfigRepository.class)))
                .setControllerAdvice(new GlobalExceptionHandler()).build();
        id = ((Number) service.start(Direction.MGTOAPP, "fake-device", List.of(1L, 2L, 3L), null).get("runId")).longValue();
    }

    private TestPoint point(long id) {
        return new TestPoint(id, Direction.MGTOAPP, "fake", (int) id, "fake-state", "fake-key",
                "fake point", "{}", TriggerType.MANUAL, "fake-state", "", JudgeMode.MANUAL, false, true, 1);
    }

    private int act(String action, long point, long revision, String extra) throws Exception {
        return mvc.perform(post("/api/runs/" + id + "/current/" + action).contentType("application/json")
                .content("{\"expectedPointId\":" + point + ",\"expectedRevision\":" + revision + extra + "}"))
                .andReturn().getResponse().getStatus();
    }

    @Test void clearFailureAtNextStepCannotLeaveAReusableStaleLogWindow() throws Exception {
        doThrow(new IllegalStateException("fixture clear failed")).when(adb).logcatClear(anyString());
        assertThatThrownBy(()->service.skip(id,1L,0L)).hasMessageContaining("clear failed");
        assertThat(service.current(id).get("status")).isEqualTo("ERROR");
        assertThatThrownBy(()->service.trigger(id,2L,1L)).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM test_result WHERE run_id=? AND result='PASS'",Integer.class,id)).isZero();
    }
    @Test void readFailureCannotProduceAutoOrManualPassEvidence() {
        when(adb.logcatDump(anyString())).thenThrow(new IllegalStateException("fixture read failed"));
        assertThatThrownBy(()->service.trigger(id,1L,0L)).hasMessageContaining("read failed");
        assertThat(service.current(id).get("pendingLog")).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM test_result WHERE run_id=?",Integer.class,id)).isZero();
    }

    @Test void failedRecaptureInvalidatesOldEvidenceAndRevisionButCanRetry() {
        service.trigger(id,1L,0L);
        when(adb.logcatDump(anyString())).thenThrow(new IllegalStateException("recapture failed"));
        assertThatThrownBy(()->service.trigger(id,1L,1L)).hasMessageContaining("recapture failed");
        assertThat(service.current(id).get("pendingLog")).isNull();
        assertThatThrownBy(()->service.judge(id,ResultStatus.PASS,"stale",1L,1L)).isInstanceOf(RuntimeException.class);
        assertThatThrownBy(()->service.judge(id,ResultStatus.PASS,"no capture",1L,2L)).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM test_result WHERE run_id=?",Integer.class,id)).isZero();
        doReturn("fake-state fresh").when(adb).logcatDump(anyString());
        service.trigger(id,1L,2L);service.judge(id,ResultStatus.PASS,"fresh",1L,3L);
        assertThat(service.storedResults(id)).singleElement().satisfies(row->assertThat(row.logSnippet()).isEqualTo("fake-state fresh"));
    }

    @Test void repeatedSkipAndDelayedJudgeCannotConsumeTheNextPoint() throws Exception {
        assertThat(act("skip", 1, 0, "")).isEqualTo(200);
        assertThat(act("skip", 1, 0, "")).isEqualTo(409);
        assertThat(act("judge", 1, 0, ",\"result\":\"PASS\",\"note\":\"late\"")).isEqualTo(409);
        assertThat(service.current(id).get("done")).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM test_result WHERE run_id=?", Integer.class, id)).isEqualTo(1);
    }

    @Test void manualLogCaptureInvalidatesEarlierDecisions() throws Exception {
        assertThat(act("trigger", 1, 0, "")).isEqualTo(200);
        assertThat(act("judge", 1, 0, ",\"result\":\"PASS\"")).isEqualTo(409);
        assertThat(act("judge", 1, 1, ",\"result\":\"PASS\"")).isEqualTo(200);
        assertThat(service.storedResults(id)).singleElement().satisfies(r -> {
            assertThat(r.pointId()).isEqualTo(1);
            assertThat(r.logSnippet()).isEqualTo("fake-state data");
        });
    }

    @Test void concurrentClicksProduceOneResult() throws Exception {
        ExecutorService clients = Executors.newFixedThreadPool(2);
        CountDownLatch ready = new CountDownLatch(2), go = new CountDownLatch(1);
        try {
            Callable<Integer> call = () -> { ready.countDown(); go.await(); return act("skip", 1, 0, ""); };
            Future<Integer> first = clients.submit(call), second = clients.submit(call);
            assertThat(ready.await(3, TimeUnit.SECONDS)).isTrue(); go.countDown();
            assertThat(List.of(first.get(5, TimeUnit.SECONDS), second.get(5, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(200, 409);
            assertThat(service.current(id).get("done")).isEqualTo(1);
        } finally { go.countDown(); clients.shutdownNow(); }
    }

    @Test void missingIdentityOrJudgeWithoutCapturedLogDoesNotAdvance() throws Exception {
        assertThat(mvc.perform(post("/api/runs/" + id + "/current/skip").contentType("application/json").content("{}"))
                .andReturn().getResponse().getStatus()).isEqualTo(400);
        assertThat(act("judge", 1, 0, ",\"result\":\"PASS\"")).isEqualTo(409);
        assertThat(act("judge", 1, 0, "")).isEqualTo(400);
        assertThat(service.current(id).get("done")).isEqualTo(0);
    }
    @Test void duplicatePointIdsStillRequireTheCorrectRevision() throws Exception {
        id = ((Number) service.start(Direction.MGTOAPP, "fake-device", List.of(1L, 1L, 3L), null).get("runId")).longValue();
        assertThat(act("skip", 1, 0, "")).isEqualTo(200);
        assertThat(act("skip", 1, 0, "")).isEqualTo(409);
        assertThat(act("skip", 1, 1, "")).isEqualTo(200);
        assertThat(service.current(id).get("done")).isEqualTo(2);
    }

    @Test void failedResultWriteDoesNotConsumeThePointOrRevision() throws Exception {
        jdbc.execute("CREATE TRIGGER reject_result BEFORE INSERT ON test_result BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
        assertThat(act("skip", 1, 0, "")).isEqualTo(500);
        assertThat(service.current(id)).containsEntry("done", 0).containsEntry("revision", 0L);
        jdbc.execute("DROP TRIGGER reject_result");
        assertThat(act("skip", 1, 0, "")).isEqualTo(200);
        assertThat(service.storedResults(id)).hasSize(1);
    }

    @Test void terminalRetryIsAConflictAndCannotChangeCompletedStatus() throws Exception {
        assertThat(act("skip", 1, 0, "")).isEqualTo(200);
        assertThat(act("skip", 2, 1, "")).isEqualTo(200);
        assertThat(act("skip", 3, 2, "")).isEqualTo(200);
        assertThat(act("skip", 3, 2, "")).isEqualTo(409);
        service.stop(id);
        assertThat(service.current(id)).containsEntry("status", "COMPLETED").containsEntry("done", 3);
    }

}
