package com.sudpanel.api;

import static org.assertj.core.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/** 私有副本隔离与清理时机：独立SQLite、真实回环收包，不接触正式数据或设备。 */
class ApiScenarioPrivateCopyTest {
    @TempDir Path directory;
    JdbcTemplate jdbc;
    ApiRepository repo;
    ApiRunner runner;
    HttpServer server;
    String base;
    final ObjectMapper json = new ObjectMapper();
    record Wire(String path, String body) {}
    final List<Wire> wires = new CopyOnWriteArrayList<>();
    volatile CountDownLatch gateEntered, gateRelease;

    @BeforeEach void setup() throws Exception {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + directory.resolve("state.db")));
        repo = new ApiRepository(jdbc);
        runner = new ApiRunner(repo, new CodeDictionary(repo), "");
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getPath();
            wires.add(new Wire(path, new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)));
            if (path.equals("/gate") && gateEntered != null) {
                gateEntered.countDown();
                try { gateRelease.await(5, TimeUnit.SECONDS); }
                catch (InterruptedException e) { Thread.currentThread().interrupt(); }
            }
            byte[] body = "{\"code\":0,\"value\":1}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(path.equals("/fail") ? 500 : 200, body.length);
            try { exchange.getResponseBody().write(body); }
            finally { exchange.close(); }
        });
        server.start();
        base = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach void close() {
        if (gateRelease != null) gateRelease.countDown();
        server.stop(0);
    }

    String rules(int expected) { return "[{\"path\":\"value\",\"op\":\"equals\",\"expect\":\"" + expected + "\"}]"; }
    ApiSpec template(String path, String body, String assertions) {
        return new ApiSpec(null, path, "POST", base + path, "{}", body, "synthetic template", "200", "0",
                2000, false, true, null, assertions, new ApiRequestOptions("JSON", null, null, null));
    }
    ApiSpec withRules(ApiSpec source, String assertions) {
        return new ApiSpec(source.id(), source.name(), source.method(), source.url(), source.headers(), source.body(), source.note(),
                source.expectStatus(), source.expectCode(), source.timeoutMs(), source.insecure(), source.enabled(), source.groupId(), assertions, source.options());
    }
    ApiScenario.Step step(String key, ApiSpec spec, boolean cleanup, boolean atEnd, boolean independent, String failure) {
        return new ApiScenario.Step(key, key, spec.id(), null, failure, cleanup, null, independent, null, null, spec, atEnd);
    }
    ApiScenario save(String name, ApiScenario.Step... steps) { return repo.saveScenario(null, new ApiScenario(null, name, List.of(steps))); }
    ApiScenario.Step normal(String key, String path) {
        var spec = repo.createCase(template(path, "{}", rules(1)));
        return step(key, spec, false, true, false, "STOP");
    }
    ApiScenario.Step cleanup(String key, String path, boolean atEnd) {
        var spec = repo.createCase(template(path, "{}", rules(1)));
        return step(key, spec, true, atEnd, false, "STOP");
    }
    List<ApiExec> finish(ApiBatch batch) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(12);
        while (runner.isRunning(batch.id()) && System.nanoTime() < deadline) Thread.sleep(5);
        assertThat(runner.isRunning(batch.id())).isFalse();
        return repo.listExecsByBatch(batch.id());
    }

    @Test void sameSourceCopiesAcrossStepsAndScenariosPersistWithoutAddingPublicCases() throws Exception {
        var source = repo.createCase(template("/source", "{\"id\":12345678901234567890123456789012345678}", rules(1)));
        var s = save("S", step("one", source, false, true, false, "CONTINUE"),
                step("two", withRules(source, rules(2)), false, true, false, "CONTINUE"));
        var t = save("T", step("three", source, false, true, false, "STOP"));
        assertThat(repo.listCases()).hasSize(1);
        assertThat(repo.getCase(source.id()).asserts()).isEqualTo(rules(1));
        var reopened = new ApiRepository(new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + directory.resolve("state.db"))));
        assertThat(reopened.getScenario(s.id()).steps()).extracting(x -> x.caseSnapshot().asserts()).containsExactly(rules(1), rules(2));
        assertThat(reopened.getScenario(t.id()).steps().getFirst().caseSnapshot().asserts()).isEqualTo(rules(1));
        assertThat(finish(runner.startScenario(s.id(), null, 0, 1))).extracting(ApiExec::verdict).containsExactly("PASS", "FAIL");
        var result = finish(runner.startScenario(t.id(), null, 0, 1)).getFirst();
        assertThat(result.verdict()).isEqualTo("PASS");
        assertThat(result.metadata()).contains("SCENARIO_COPY", "three");
        assertThat(wires).allSatisfy(w -> assertThat(w.body()).contains("12345678901234567890123456789012345678"));
    }

    @Test void editingAndDeletingSourceCannotReplaceTheScenarioTemplateOrCurrentReplay() throws Exception {
        var source = repo.createCase(template("/original", "{\"from\":\"copy\"}", rules(1)));
        var scenario = save("copy", step("one", source, false, true, false, "STOP"));
        var original = runner.startScenario(scenario.id(), null, 0, 1);
        finish(original);
        repo.updateCase(source.id(), template("/changed", "{\"from\":\"source\"}", rules(2)));
        assertThat(runner.planDifference(original.id()).changed()).isFalse();
        repo.deleteCase(source.id());
        assertThat(runner.planDifference(original.id()).currentAvailable()).isTrue();
        assertThat(runner.planDifference(original.id()).changed()).isFalse();
        assertThat(finish(runner.replay(original.id(), "CURRENT", null, true))).extracting(ApiExec::verdict).containsExactly("PASS");
        assertThat(finish(runner.replay(original.id(), "ORIGINAL", null, true))).extracting(ApiExec::verdict).containsExactly("PASS");
        assertThat(wires).extracting(Wire::path).containsExactly("/original", "/original", "/original");
        assertThat(repo.saveScenario(scenario.id(), repo.getScenario(scenario.id())).steps().getFirst().caseSnapshot().body()).contains("copy");
    }

    @Test void editingOnePrivateAssertionChangesOnlyCurrentReplayAndKeepsOriginalHistory() throws Exception {
        var source = repo.createCase(template("/one", "{}", rules(1)));
        var scenario = save("copy", step("one", source, false, true, false, "STOP"));
        var original = runner.startScenario(scenario.id(), null, 0, 1);
        var old = finish(original).getFirst();
        repo.saveScenario(scenario.id(), new ApiScenario(scenario.id(), scenario.name(), List.of(
                step("one", withRules(source, rules(2)), false, true, false, "STOP"))));
        assertThat(runner.planDifference(original.id()).changed()).isTrue();
        assertThat(finish(runner.replay(original.id(), "CURRENT", null, true))).extracting(ApiExec::verdict).containsExactly("FAIL");
        assertThat(finish(runner.replay(original.id(), "ORIGINAL", null, true))).extracting(ApiExec::verdict).containsExactly("PASS");
        assertThat(repo.listExecsByBatch(original.id()).getFirst()).isEqualTo(old);
        assertThat(repo.getCase(source.id()).asserts()).isEqualTo(rules(1));
    }

    @Test void inheritedEnvironmentIsFixedButItsValuesRemainReferenced() throws Exception {
        long first = repo.createEnv("first").id(), second = repo.createEnv("second").id();
        repo.bindUngroupedEnvironment(first);
        repo.saveVars(first, List.of(), List.of(), List.of(new ApiVariables.Var("marker", "first-value")));
        repo.saveVars(second, List.of(), List.of(), List.of(new ApiVariables.Var("marker", "wrong-env")));
        var source = repo.createCase(template("/env", "{\"value\":\"{{marker}}\"}", rules(1)));
        var scenario = save("environment", step("one", source, false, true, false, "STOP"));
        assertThat(scenario.steps().getFirst().envId()).isEqualTo(first);
        repo.bindUngroupedEnvironment(second);
        repo.saveVars(first, List.of(), List.of(), List.of(new ApiVariables.Var("marker", "updated-value")));
        assertThat(finish(runner.startScenario(scenario.id(), null, 0, 1)).getFirst().verdict()).isEqualTo("PASS");
        assertThat(wires.getFirst().body()).contains("updated-value").doesNotContain("wrong-env");
    }

    @Test void legacySceneReadsWithoutRewriteThenExplicitSaveCreatesPrivateCopy() throws Exception {
        var source = repo.createCase(template("/legacy", "{}", rules(1)));
        String definition = "{\"name\":\"legacy\",\"steps\":[{\"key\":\"one\",\"caseId\":" + source.id() + ",\"cleanup\":false,\"onFailure\":\"STOP\"}]}";
        jdbc.update("INSERT INTO api_scenario(name,definition,updated_at) VALUES (?,?,?)", "legacy", definition, "2026-10-30T00:00:00Z");
        long id = jdbc.queryForObject("SELECT max(id) FROM api_scenario", Long.class);
        assertThat(repo.getScenario(id).steps().getFirst().caseSnapshot()).isNull();
        finish(runner.startScenario(id, null, 0, 1));
        assertThat(jdbc.queryForObject("SELECT definition FROM api_scenario WHERE id=?", String.class, id)).isEqualTo(definition);
        assertThat(repo.saveScenario(id, repo.getScenario(id)).steps().getFirst().caseSnapshot()).isNotNull();
        repo.deleteCase(source.id());
        assertThat(finish(runner.startScenario(id, null, 0, 1)).getFirst().verdict()).isEqualTo("PASS");
    }

    @Test void invalidPrivateAssertionRefusesSaveWithoutChangingExistingScene() {
        var source = repo.createCase(template("/one", "{}", rules(1)));
        var scenario = save("copy", step("one", source, false, true, false, "STOP"));
        assertThatThrownBy(() -> repo.saveScenario(scenario.id(), new ApiScenario(scenario.id(), "copy", List.of(
                step("one", withRules(source, "[broken"), false, true, false, "STOP"))))).isInstanceOf(IllegalArgumentException.class);
        assertThat(repo.getScenario(scenario.id())).isEqualTo(scenario);
    }

    @Test void copyWithoutAnyPublicSourceStillExecutesFreezesAndReplays() throws Exception {
        var scenario = save("unbound", step("private", template("/unbound", "{}", rules(1)), false, true, false, "STOP"));
        assertThat(repo.listCases()).isEmpty();
        assertThat(scenario.steps().getFirst().caseId()).isNull();
        var batch = runner.startScenario(scenario.id(), null, 0, 1);
        assertThat(finish(batch)).extracting(ApiExec::verdict).containsExactly("PASS");
        assertThat(repo.getBatch(batch.id()).caseIds()).isEmpty();
        assertThat(runner.plan(batch.id()).stepCount()).isEqualTo(1);
        assertThat(runner.planDifference(batch.id()).currentAvailable()).isTrue();
        assertThat(finish(runner.replay(batch.id(), "CURRENT", null, true))).extracting(ApiExec::verdict).containsExactly("PASS");
        assertThat(finish(runner.replay(batch.id(), "ORIGINAL", null, true))).extracting(ApiExec::verdict).containsExactly("PASS");
        assertThat(wires).extracting(Wire::path).containsExactly("/unbound", "/unbound", "/unbound");
    }

    @Test void inPlaceCleanupRunsInVisibleOrderOncePerDataRowAndRound() throws Exception {
        var scenario = save("positions", normal("first", "/first"), cleanup("middle", "/middle", false), normal("last", "/last"), cleanup("tail", "/tail", true));
        var batch = runner.startDataBatch("rows", null, scenario.id(), new ApiDataSet.Input("JSON", "[{\"id\":1},{\"id\":2}]"), 0, 2);
        var results = finish(batch);
        assertThat(runner.plan(batch.id()).steps()).extracting(ApiPlanReview.StepView::cleanupAtEnd).containsExactly(false, false, false, true);
        assertThat(results).hasSize(16).allSatisfy(x -> assertThat(x.verdict()).isEqualTo("PASS"));
        assertThat(wires).extracting(Wire::path).containsExactly("/first", "/middle", "/last", "/tail", "/first", "/middle", "/last", "/tail", "/first", "/middle", "/last", "/tail", "/first", "/middle", "/last", "/tail");
        assertThat(results.get(1).metadata()).contains("\"phase\":\"NORMAL\"", "\"cleanupAtEnd\":false");
        assertThat(results.get(3).metadata()).contains("\"phase\":\"CLEANUP\"");
    }

    @Test void priorStopSkipsInPlaceUnlessIndependentButAlwaysAttemptsTail() throws Exception {
        var failure = normal("failure", "/fail");
        var middle = cleanup("middle", "/middle", false);
        var independent = step("independent", repo.createCase(template("/independent", "{}", rules(1))), true, false, true, "STOP");
        var scenario = save("fail", failure, middle, independent, cleanup("tail", "/tail", true));
        assertThat(finish(runner.startScenario(scenario.id(), null, 0, 1))).extracting(ApiExec::verdict).containsExactly("FAIL", "SKIP", "PASS", "PASS");
        assertThat(wires).extracting(Wire::path).containsExactly("/fail", "/independent", "/tail");
    }

    @Test void continueFailureStillRunsInPlaceAndASecondTailAfterFailedCleanup() throws Exception {
        var failure = step("failure", repo.createCase(template("/fail", "{}", rules(1))), false, true, false, "CONTINUE");
        var scenario = save("continue", failure, cleanup("middle", "/middle", false), cleanup("bad-tail", "/fail", true), cleanup("tail", "/tail", true));
        assertThat(finish(runner.startScenario(scenario.id(), null, 0, 1))).extracting(ApiExec::verdict).containsExactly("FAIL", "PASS", "FAIL", "PASS");
        assertThat(wires).extracting(Wire::path).containsExactly("/fail", "/middle", "/fail", "/tail");
    }

    @Test void disabledPrivateCopyRemainsSkippedAfterPublicSourceIsEnabled() throws Exception {
        var original = template("/disabled", "{}", rules(1));
        var disabled = repo.createCase(new ApiSpec(null, original.name(), original.method(), original.url(), original.headers(), original.body(), null,
                "200", "0", 2000, false, false, null, original.asserts(), original.options()));
        var scenario = save("disabled", step("middle", disabled, true, false, false, "STOP"), step("tail", disabled, true, true, false, "STOP"));
        repo.updateCase(disabled.id(), original);
        assertThat(finish(runner.startScenario(scenario.id(), null, 0, 1))).extracting(ApiExec::verdict).containsExactly("SKIP", "SKIP");
        assertThat(wires).isEmpty();
    }

    @Test void normalAndImmediateStopNeverSendInPlaceButStillAttemptTailOnce() throws Exception {
        for (boolean immediate : List.of(false, true)) {
            wires.clear();
            gateEntered = new CountDownLatch(1); gateRelease = new CountDownLatch(1);
            var scenario = save("stop-" + immediate, normal("gate", "/gate"),
                    step("middle", repo.createCase(template("/middle", "{}", rules(1))), true, false, true, "STOP"), cleanup("tail", "/tail", true));
            var batch = runner.startScenario(scenario.id(), null, 0, 3);
            assertThat(gateEntered.await(3, TimeUnit.SECONDS)).isTrue();
            runner.stop(batch.id(), immediate);
            gateRelease.countDown();
            var results = finish(batch);
            assertThat(results).hasSize(3);
            assertThat(results.get(1).verdict()).isEqualTo("SKIP");
            assertThat(results.get(2).verdict()).isEqualTo("PASS");
            assertThat(wires).extracting(Wire::path).containsExactly("/gate", "/tail");
            assertThat(repo.getBatch(batch.id()).status()).isEqualTo("STOPPED");
        }
    }
}
