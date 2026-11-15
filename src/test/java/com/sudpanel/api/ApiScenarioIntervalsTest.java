package com.sudpanel.api;

import static org.assertj.core.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/** 只用临时 SQLite 和环回 HTTP，核对两类间隔以及冻结/重放/停止边界。 */
class ApiScenarioIntervalsTest {
    @TempDir Path directory;
    JdbcTemplate jdbc;
    ApiRepository repo;
    ApiRunner runner;
    HttpServer server;
    String base;
    record Hit(String path, long nanos) {}
    List<Hit> hits = new CopyOnWriteArrayList<>();
    AtomicInteger polls = new AtomicInteger();

    @BeforeEach void setup() throws Exception {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + directory.resolve("state.db")));
        repo = new ApiRepository(jdbc);
        runner = new ApiRunner(repo, new CodeDictionary(repo), "");
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getPath();
            hits.add(new Hit(path, System.nanoTime()));
            exchange.getRequestBody().readAllBytes();
            String response = path.equals("/poll") ? "{\"ready\":" + (polls.incrementAndGet() >= 2) + "}" : "{}";
            byte[] body = response.getBytes(java.nio.charset.StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        base = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach void close() { server.stop(0); }

    ApiSpec request(String path) {
        return repo.createCase(new ApiSpec(null, path, "POST", base + path, "{}", "{}", null,
                "200", null, 2000, false, true, null, null, new ApiRequestOptions("JSON", null, null, null)));
    }
    ApiScenario.Step step(String key, boolean cleanup) {
        return new ApiScenario.Step(key, key, request("/" + key).id(), null, "STOP", cleanup, null);
    }
    ApiScenario scenario(List<ApiScenario.Step> steps) { return repo.saveScenario(null, new ApiScenario(null, "间隔测试", steps)); }
    List<ApiExec> finished(ApiBatch batch) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (runner.isRunning(batch.id()) && System.nanoTime() < deadline) Thread.sleep(5);
        assertThat(runner.isRunning(batch.id())).isFalse();
        return repo.listExecsByBatch(batch.id());
    }
    long gap(int first, int second) { return TimeUnit.NANOSECONDS.toMillis(hits.get(second).nanos() - hits.get(first).nanos()); }
    void waiting(long batchId) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (System.nanoTime() < deadline) {
            if (runner.progress(batchId).get("current") instanceof ApiRunner.CurrentStep step && "STEP_INTERVAL".equals(step.phase())) return;
            Thread.sleep(5);
        }
        fail("未进入普通步骤间隔");
    }

    @Test void roundGapAndNormalStepGapAreIndependentAndCleanupDoesNotUseStepGap() throws Exception {
        var scenario = scenario(List.of(step("first", false), step("second", false), step("cleanup", true)));
        var batch = runner.startScenario(scenario.id(), null, 1, 2, 1);
        assertThat(finished(batch)).hasSize(6).allSatisfy(result -> assertThat(result.verdict()).isEqualTo(ApiExec.PASS));
        assertThat(hits).extracting(Hit::path).containsExactly("/first", "/second", "/cleanup", "/first", "/second", "/cleanup");
        assertThat(gap(0, 1)).isGreaterThanOrEqualTo(950);
        assertThat(gap(2, 3)).isGreaterThanOrEqualTo(950);
        assertThat(gap(3, 4)).isGreaterThanOrEqualTo(950);
        assertThat(gap(1, 2)).isLessThan(900);
        assertThat(gap(4, 5)).isLessThan(900);
        assertThat(repo.getExecutionPlan(batch.id()).intervalSeconds()).isEqualTo(1);
        assertThat(runner.plan(batch.id()).stepIntervalSeconds()).isEqualTo(1);
    }

    @Test void legacyApiAndMissingFrozenJsonFieldKeepZeroNormalStepGap() throws Exception {
        var scenario = scenario(List.of(step("first", false), step("second", false)));
        var batch = runner.startScenario(scenario.id(), null, 0, 1);
        finished(batch);
        var mapper = new ObjectMapper().disable(com.fasterxml.jackson.databind.MapperFeature.AUTO_DETECT_IS_GETTERS);
        var value = mapper.valueToTree(repo.getExecutionPlan(batch.id()));
        ((com.fasterxml.jackson.databind.node.ObjectNode) value).remove("stepIntervalSeconds");
        var legacy = mapper.treeToValue(value, ApiExecutionPlan.class);
        assertThat(legacy.stepIntervalSeconds()).isZero();
        assertThat(gap(0, 1)).isLessThan(900);
        assertThat(new ApiExecutionPlan(1, legacy.kind(), legacy.name(), legacy.capturedAt(), legacy.steps(), legacy.rows(),
                1, 0, legacy.scenarioId(), legacy.scenarioName(), null).stepIntervalSeconds()).isZero();
    }

    @Test void stoppingDuringNormalStepGapSkipsNextRequestAndStillRunsCleanupQuickly() throws Exception {
        var scenario = scenario(List.of(step("first", false), step("second", false), step("cleanup", true)));
        var batch = runner.startScenario(scenario.id(), null, 0, 1, 10);
        waiting(batch.id());
        long stopped = System.nanoTime();
        runner.stop(batch.id(), false);
        assertThat(finished(batch)).extracting(ApiExec::verdict).containsExactly(ApiExec.PASS, ApiExec.SKIP, ApiExec.PASS);
        assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - stopped)).isLessThan(1000);
        assertThat(hits).extracting(Hit::path).containsExactly("/first", "/cleanup");
        assertThat(repo.getBatch(batch.id()).status()).isEqualTo(ApiBatch.STOPPED);
    }

    @Test void encryptedPlanReopenOriginalCurrentReplayAndFailureRetryPreserveStepGap() throws Exception {
        var first = step("first", false);
        var second = step("second", false);
        var failing = repo.getCase(second.caseId());
        repo.updateCase(failing.id(), new ApiSpec(failing.id(), failing.name(), failing.method(), failing.url(), failing.headers(), failing.body(), failing.note(),
                "201", failing.expectCode(), failing.timeoutMs(), failing.insecure(), failing.enabled(), failing.groupId(), failing.asserts(), failing.options()));
        var scenario = scenario(List.of(first, second, step("cleanup", true)));
        var original = runner.startScenario(scenario.id(), null, 0, 1, 1);
        finished(original);
        var reopened = new ApiRepository(new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + directory.resolve("state.db"))));
        assertThat(reopened.getExecutionPlan(original.id()).stepIntervalSeconds()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT sealed_plan FROM api_batch_plan WHERE batch_id=?", String.class, original.id())).doesNotContain("stepIntervalSeconds");
        for (String source : List.of("ORIGINAL", "CURRENT")) {
            var replay = runner.replay(original.id(), source, null, true);
            assertThat(repo.getExecutionPlan(replay.id()).stepIntervalSeconds()).isEqualTo(1);
            finished(replay);
            var retry = runner.retryFailed(original.id(), source, null, true);
            assertThat(repo.getExecutionPlan(retry.id()).stepIntervalSeconds()).isEqualTo(1);
            finished(retry);
        }
        assertThat(hits.stream().filter(hit -> hit.path().equals("/cleanup"))).hasSize(5);
    }

    @Test void dataDrivenGapAppliesInsideEachRowAndDoesNotAddAfterFinalStep() throws Exception {
        var scenario = scenario(List.of(step("first", false), step("second", false), step("cleanup", true)));
        var batch = runner.startDataBatch("data", null, scenario.id(), new ApiDataSet.Input("JSON", "[{\"id\":1},{\"id\":2}]"), 1, 1, 1);
        assertThat(finished(batch)).hasSize(6);
        assertThat(gap(0, 1)).isGreaterThanOrEqualTo(950);
        assertThat(gap(2, 3)).isGreaterThanOrEqualTo(950);
        assertThat(gap(3, 4)).isGreaterThanOrEqualTo(950);
        assertThat(gap(4, 5)).isLessThan(900);
        assertThat(repo.getExecutionPlan(batch.id()).stepIntervalSeconds()).isEqualTo(1);
    }

    @Test void normalGapDoesNotChangePollGapAndStepDelayRemainsAdditional() throws Exception {
        var first = step("first", false);
        var polling = new ApiScenario.Step("poll", "poll", request("/poll").id(), null, "STOP", false, null, false, 200L,
                new ApiScenario.Poll(2, 80L, 3000L, "[{\"path\":\"ready\",\"op\":\"equals\",\"expect\":true}]"));
        var scenario = scenario(List.of(first, polling, step("cleanup", true)));
        finished(runner.startScenario(scenario.id(), null, 0, 1, 1));
        assertThat(hits).extracting(Hit::path).containsExactly("/first", "/poll", "/poll", "/cleanup");
        assertThat(gap(0, 1)).isGreaterThanOrEqualTo(1150);
        assertThat(gap(1, 2)).isBetween(75L, 900L);
        assertThat(gap(2, 3)).isLessThan(900);
    }

    @Test void invalidNormalStepGapRejectsBeforeCreatingBatch() {
        var scenario = scenario(List.of(step("first", false)));
        for (int value : List.of(-1, 3601)) assertThatThrownBy(() -> runner.startScenario(scenario.id(), null, 0, 1, value))
                .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("普通步骤间隔");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM api_batch", Integer.class)).isZero();
        assertThat(hits).isEmpty();
    }
}
