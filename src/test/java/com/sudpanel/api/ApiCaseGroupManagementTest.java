package com.sudpanel.api;

import static org.assertj.core.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import com.sudpanel.api.configarchive.ApiConfigArchive;
import com.sudpanel.web.ApiTestController;
import com.sudpanel.web.GlobalExceptionHandler;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class ApiCaseGroupManagementTest {
    @TempDir Path dir;
    JdbcTemplate jdbc;
    ApiRepository repo;
    ObjectMapper json = new ObjectMapper();

    @BeforeEach void setup() {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dir.resolve("groups.db")));
        repo = new ApiRepository(jdbc);
    }

    private ApiSpec spec(String name, Long group) {
        return new ApiSpec(null, name, "GET", "{{base}}/echo", "{}", null, null,
                "200", "", 2000, false, true, group, null);
    }

    @Test void deletesSeveralGroupsAtomicallyWithoutDeletingAnyCase() {
        var first = repo.createCaseGroup("first", null);
        var second = repo.createCaseGroup("second", null);
        var keep = repo.createCaseGroup("keep", null);
        var a = repo.createCase(spec("a", first.id()));
        var b = repo.createCase(spec("b", second.id()));
        var c = repo.createCase(spec("c", keep.id()));
        assertThat(repo.batchDeleteCaseGroups(List.of(first.id(), second.id(), first.id()))).isEqualTo(2);
        assertThat(repo.listCaseGroups()).extracting(ApiCaseGroup::id).containsExactly(keep.id());
        assertThat(repo.listCases()).hasSize(3);
        assertThat(repo.getCase(a.id()).groupId()).isNull();
        assertThat(repo.getCase(b.id()).groupId()).isNull();
        assertThat(repo.getCase(c.id()).groupId()).isEqualTo(keep.id());
    }

    @Test void staleOrInvalidBatchDoesNotUnbindEarlierCases() {
        var group = repo.createCaseGroup("kept", null);
        var c = repo.createCase(spec("kept", group.id()));
        assertThatThrownBy(() -> repo.batchDeleteCaseGroups(List.of(group.id(), 999999L))).isInstanceOf(IllegalStateException.class);
        for (List<Long> ids : Arrays.asList(List.<Long>of(), Arrays.asList(group.id(), null), List.of(0L), List.of(-1L)))
            assertThatThrownBy(() -> repo.batchDeleteCaseGroups(ids)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> repo.batchDeleteCaseGroups(null)).isInstanceOf(IllegalArgumentException.class);
        assertThat(repo.getCase(c.id()).groupId()).isEqualTo(group.id());
        assertThat(repo.getCaseGroup(group.id()).caseCount()).isEqualTo(1);
    }

    @Test void batchDeleteEndpointAcceptsAnAtomicBatchAndRejectsInvalidInput() throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(new ApiTestController(repo, new ApiRunner(repo, new CodeDictionary(repo), "")))
                .setControllerAdvice(new GlobalExceptionHandler()).build();
        var group = repo.createCaseGroup("endpoint", null);
        var c = repo.createCase(spec("kept", group.id()));
        mvc.perform(post("/api/apitest/case-groups/batch-delete").contentType("application/json").content("{\"ids\":[]}"))
                .andExpect(status().isBadRequest());
        mvc.perform(post("/api/apitest/case-groups/batch-delete").contentType("application/json")
                .content("{\"ids\":[" + group.id() + ",999999]}"))
                .andExpect(status().isBadRequest());
        assertThat(repo.getCase(c.id()).groupId()).isEqualTo(group.id());
        mvc.perform(post("/api/apitest/case-groups/batch-delete").contentType("application/json")
                .content("{\"ids\":[" + group.id() + "]}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.deleted").value(1));
        assertThat(repo.getCase(c.id()).groupId()).isNull();
    }

    @Test void ungroupedAndGroupBindingEndpointsSaveClearAndValidateEnvironment() throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(new ApiTestController(repo, new ApiRunner(repo, new CodeDictionary(repo), "")))
                .setControllerAdvice(new GlobalExceptionHandler()).build();
        var env = repo.createEnv("endpoint environment");
        var group = repo.createCaseGroup("endpoint group", env.id());
        String path = "/api/apitest/case-groups/ungrouped-environment";
        mvc.perform(get(path)).andExpect(status().isOk()).andExpect(content().json("{\"envId\":null}"));
        mvc.perform(put(path).contentType("application/json").content("{\"envId\":" + env.id() + "}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.envId").value((int) env.id()));
        mvc.perform(put(path).contentType("application/json").content("{\"envId\":999999}"))
                .andExpect(status().isBadRequest());
        mvc.perform(get(path)).andExpect(jsonPath("$.envId").value((int) env.id()));
        mvc.perform(put("/api/apitest/case-groups/" + group.id() + "/environment").contentType("application/json")
                .content("{\"envId\":null}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.envId").isEmpty());
        mvc.perform(put(path).contentType("application/json").content("{\"envId\":null}"))
                .andExpect(status().isOk()).andExpect(content().json("{\"envId\":null}"));
        assertThat(repo.defaultEnvId()).isEqualTo(1);
    }

    @Test void deleteFailureRollsBackAllGroupAndCaseChangesWithoutSpringProxy() {
        var first = repo.createCaseGroup("first", null);
        var second = repo.createCaseGroup("second", null);
        var a = repo.createCase(spec("a", first.id()));
        var b = repo.createCase(spec("b", second.id()));
        var beforeCases = jdbc.queryForList("SELECT * FROM api_case ORDER BY id");
        var beforeGroups = jdbc.queryForList("SELECT * FROM api_case_group ORDER BY id");
        jdbc.execute("CREATE TRIGGER reject_group_delete BEFORE DELETE ON api_case_group WHEN OLD.name='second' "
                + "BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
        assertThatThrownBy(() -> repo.batchDeleteCaseGroups(List.of(first.id(), second.id()))).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForList("SELECT * FROM api_case ORDER BY id")).isEqualTo(beforeCases);
        assertThat(jdbc.queryForList("SELECT * FROM api_case_group ORDER BY id")).isEqualTo(beforeGroups);
        assertThat(repo.getCase(a.id()).groupId()).isEqualTo(first.id());
        assertThat(repo.getCase(b.id()).groupId()).isEqualTo(second.id());
    }

    @Test void ungroupedBindingPersistsAcrossRestartAndOnlyAppliesToUngroupedCases() {
        var bound = repo.createEnv("ungrouped environment");
        var other = repo.createEnv("group environment");
        var group = repo.createCaseGroup("group", other.id());
        var unboundGroup = repo.createCaseGroup("default group", null);
        var ungrouped = repo.createCase(spec("ungrouped", null));
        var grouped = repo.createCase(spec("grouped", group.id()));
        var noBinding = repo.createCase(spec("default", unboundGroup.id()));
        repo.bindUngroupedEnvironment(bound.id());
        repo = new ApiRepository(jdbc);
        assertThat(repo.ungroupedEnvironmentBinding()).isEqualTo(bound.id());
        assertThat(repo.resolveEnvForCase(ungrouped.id())).isEqualTo(bound.id());
        assertThat(repo.resolveEnvForSpec(spec("unsaved", null), null)).isEqualTo(bound.id());
        assertThat(repo.resolveEnvForCase(grouped.id())).isEqualTo(other.id());
        assertThat(repo.resolveEnvForCase(noBinding.id())).isEqualTo(1L);
        assertThat(repo.resolveEnvForSpec(ungrouped, other.id())).isEqualTo(other.id());
        assertThat(repo.defaultEnvId()).isEqualTo(1L);
        repo.bindUngroupedEnvironment(null);
        assertThat(repo.resolveEnvForCase(ungrouped.id())).isEqualTo(1L);
    }

    @Test void invalidEnvironmentIsRejectedAndDeletingBoundEnvironmentReturnsToDefault() {
        var env = repo.createEnv("disposable");
        var group = repo.createCaseGroup("group", env.id());
        repo.bindUngroupedEnvironment(env.id());
        assertThatThrownBy(() -> repo.bindUngroupedEnvironment(999999L)).isInstanceOf(IllegalStateException.class);
        assertThat(repo.ungroupedEnvironmentBinding()).isEqualTo(env.id());
        assertThatThrownBy(() -> repo.bindCaseGroupEnvironment(group.id(), 999999L)).isInstanceOf(IllegalStateException.class);
        repo.bindCaseGroupEnvironment(group.id(), null);
        assertThat(repo.getCaseGroup(group.id()).envId()).isNull();
        repo.deleteEnv(env.id());
        assertThat(repo.ungroupedEnvironmentBinding()).isNull();
        assertThat(repo.ungroupedEnvironmentId()).isEqualTo(1L);
    }

    @Test void deletedGroupCasesAdoptUngroupedEnvironmentWithoutChangingOtherGroups() {
        var env = repo.createEnv("ungrouped destination");
        repo.bindUngroupedEnvironment(env.id());
        var group = repo.createCaseGroup("remove", null);
        var c = repo.createCase(spec("move", group.id()));
        assertThat(repo.resolveEnvForCase(c.id())).isEqualTo(1L);
        repo.batchDeleteCaseGroups(List.of(group.id()));
        assertThat(repo.resolveEnvForCase(c.id())).isEqualTo(env.id());
    }

    @Test void actualRunUsesBindingAndFrozenEnvironmentSurvivesBindingChange() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            byte[] body = exchange.getRequestURI().getPath().getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        try {
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            var env = repo.createEnv("chosen");
            repo.saveVars(1L, List.of(new ApiVariables.Var("base", base + "/default")), List.of(), List.of());
            repo.saveVars(env.id(), List.of(new ApiVariables.Var("base", base + "/chosen")), List.of(), List.of());
            repo.bindUngroupedEnvironment(env.id());
            var c = repo.createCase(spec("live mock", null));
            var runner = new ApiRunner(repo, new CodeDictionary(repo), "");
            var frozen = runner.snapshotEnvironment(c, null);
            assertThat(runner.runOnce(List.of(c.id())).getFirst().respBody()).isEqualTo("/chosen/echo");
            var batch = runner.startBatch("frozen binding", List.of(c.id()), 0, 1);
            waitBatch(runner, batch.id());
            repo.bindUngroupedEnvironment(null);
            assertThat(runner.runOnce(List.of(c.id())).getFirst().respBody()).isEqualTo("/default/echo");
            assertThat(runner.executeWithEnvironment(c, frozen, Map.of(), null, 1, 1).respBody()).isEqualTo("/chosen/echo");
            assertThat(runner.planDifference(batch.id()).changes()).extracting(ApiPlanReview.Change::field).contains("environment.binding");
            var replay = runner.replay(batch.id(), "ORIGINAL", null, false);
            waitBatch(runner, replay.id());
            assertThat(repo.listExecsByBatch(replay.id()).getFirst().respBody()).isEqualTo("/chosen/echo");
        } finally { server.stop(0); }
    }

    private void waitBatch(ApiRunner runner, long batchId) throws InterruptedException {
        long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(5);
        while (runner.isRunning(batchId) && System.nanoTime() < deadline) Thread.sleep(10);
        assertThat(runner.isRunning(batchId)).isFalse();
    }

    @Test void archivePreservesUngroupedExecutionEnvironmentWithoutOverwritingLocalBinding() throws Exception {
        var env = repo.createEnv("source binding");
        repo.bindUngroupedEnvironment(env.id());
        var c = repo.createCase(spec("migrate", null));
        var archive = new ApiConfigArchive(repo, jdbc);
        var source = archive.export(true);
        assertThat(source.ungroupedEnvId()).isEqualTo(env.id());
        var imported = archive.commit(json.writeValueAsString(source));
        assertThat(repo.resolveEnvForCase(imported.caseIds().get(c.id()))).isEqualTo(imported.environmentIds().get(env.id()));
        assertThat(repo.ungroupedEnvironmentBinding()).isEqualTo(env.id());
        assertThat(repo.defaultEnvId()).isEqualTo(1L);
        var legacy = (ObjectNode) json.valueToTree(source);
        legacy.remove("ungroupedEnvId");
        var oldImported = archive.commit(legacy.toString());
        assertThat(repo.resolveEnvForCase(oldImported.caseIds().get(c.id()))).isEqualTo(oldImported.environmentIds().get(1L));
        var invalid = (ObjectNode) json.valueToTree(source);
        invalid.put("ungroupedEnvId", 999999L);
        assertThat(archive.preview(invalid.toString()).valid()).isFalse();
        assertThat(archive.export(false).ungroupedEnvId()).isEqualTo(env.id());
    }
}
