package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.config.AppProperties;
import java.awt.image.BufferedImage;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.server.ResponseStatusException;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

/** Pure log probes, local HTTP request objects and temporary files only; never invokes a real device. */
class VisibilitySafetyTest {
    @TempDir Path directory;
    private final ObjectMapper json = new ObjectMapper();
    private final AdbClient adb = mock(AdbClient.class);
    private Path root() { return directory.resolve("data/screenshots/ui-visibility"); }
    private String line(String time, String message) { return time + " 11 7 I Fixture: " + message + "\n"; }
    private String pair(String markerTime, String payloadTime) {
        return line(markerTime, "onGetGameCfg") + line(payloadTime, "getGameCfg success {\"ui\":{\"join_btn\":{\"hide\":false}}}");
    }

    @Test void numericOverflowDoesNotMakeSceneEventsOrLoadingSuccessful() {
        for (String invalid : List.of("4294967296", "-4294967296", "18446744073709551616", "\"0\"", "0.0", "null")) {
            assertThat(VisibilityEvidence.event(line("101.1", "mg_common_player_in {\"isIn\":true,\"retCode\":" + invalid + "}"),
                    new BigDecimal("100"), "11", "mg_common_player_in", "isIn", true)).as("retCode=%s", invalid).isFalse();
            assertThat(VisibilityEvidence.loaded(line("101.1", "mg_common_game_load_percent {\"percent\":100,\"code\":" + invalid + "}"),
                    new BigDecimal("100"), "11")).as("code=%s", invalid).isFalse();
        }
        for (String invalid : List.of("4294967396", "-4294967196", "\"100\"", "100.0")) {
            assertThat(VisibilityEvidence.loaded(line("101.1", "mg_common_game_load_percent {\"percent\":" + invalid + ",\"code\":0}"),
                    new BigDecimal("100"), "11")).as("percent=%s", invalid).isFalse();
        }
    }

    @Test void payloadCannotPredateItsCallbackEvenWhenItAppearsLaterInTheDump() {
        assertThat(VisibilityEvidence.config(pair("105.000000", "101.000000"), new BigDecimal("100"))).isNull();
        assertThat(VisibilityEvidence.config(pair("105.000005", "105.000004"), new BigDecimal("100"))).isNull();
        assertThat(VisibilityEvidence.config(pair("105.000005", "105.000005"), new BigDecimal("100"))).isNotNull();
    }

    @Test void lobbySoundIsObservedInsideSettingsMenu() {
        var entry = VisibilityEvidence.CASES.stream().filter(item -> item.id().equals("setting")).findFirst().orElseThrow();
        assertThat(entry.scene()).isEqualTo("SETTINGS");
        assertThat(entry.fields()).containsExactly("lobby_setting_btn");
    }

    private MockHttpServletRequest request(String method, String host, String origin) {
        var request = new MockHttpServletRequest(method, "/api/visibility/runs/fixture/restore");
        request.setRemoteAddr("127.0.0.1"); request.setScheme("http"); request.setServerName(host); request.setServerPort(18790);
        request.addHeader("Host", host + ":18790");
        if (origin != null) request.addHeader("Origin", origin);
        return request;
    }

    @Test void crossOriginFormWriteCannotControlTheLocalPhone() {
        for (String origin : List.of("https://example.invalid", "http://127.0.0.1:18800", "null", "http://127.0.0.1:18790.evil.invalid")) {
            var request = request("POST", "127.0.0.1", origin);
            request.setContentType("application/x-www-form-urlencoded");
            assertThatThrownBy(() -> VisibilityController.local(request)).as(origin).isInstanceOf(ResponseStatusException.class);
        }
    }

    @Test void sameOriginAndLocalCliRemainUsableButNonLoopbackRequestsDoNot() {
        assertThatCode(() -> VisibilityController.local(request("POST", "127.0.0.1", "http://127.0.0.1:18790"))).doesNotThrowAnyException();
        assertThatCode(() -> VisibilityController.local(request("POST", "127.0.0.1", null))).doesNotThrowAnyException();
        var remote = request("GET", "127.0.0.1", null); remote.setRemoteAddr("192.0.2.10");
        assertThatThrownBy(() -> VisibilityController.local(remote)).isInstanceOf(ResponseStatusException.class);
    }

    @Test void nonLocalHostCannotRebindToTheLoopbackListener() {
        assertThatThrownBy(() -> VisibilityController.local(request("POST", "evidence.example.invalid", "http://evidence.example.invalid:18790")))
                .isInstanceOf(ResponseStatusException.class);
    }

    @SuppressWarnings("unchecked")
    private VisibilityService service() {
        AppProperties properties = mock(AppProperties.class);
        when(properties.dbPath()).thenReturn(directory.resolve("data/fixture.db").toString());
        when(properties.resourceIdFile()).thenReturn(directory.resolve("config/resource-ids.properties").toString());
        ObjectProvider<MaintenanceActivity> provider = mock(ObjectProvider.class);
        return new VisibilityService(adb, json, properties, provider, mock(JdbcTemplate.class));
    }

    private ObjectNode record(String status, String restoration) {
        ObjectNode record = json.createObjectNode();
        record.put("id", UUID.randomUUID().toString()); record.put("revision", 3); record.put("status", status);
        record.put("gameName", "fixture game"); record.put("startedAt", "2026-01-01T00:00:00Z"); record.putNull("endedAt");
        record.put("restoration", restoration); record.put("stage", "fixture stage"); record.put("notice", "");
        record.putArray("selectedCases").add("join");
        ObjectNode config = record.putObject("originalConfig").putObject("ui");
        ObjectNode settings = record.putObject("originalSettings");
        for (String field : VisibilityEvidence.FIELDS) { config.putObject(field).put("hide", false); settings.put(field, false); }
        record.set("profile", json.valueToTree(profile()));
        ObjectNode item = record.putArray("results").addObject(); item.put("id", "join"); item.put("name", "fixture join");
        item.put("verdict", "PENDING"); item.put("note", ""); item.put("status", "CAPTURED");
        item.putObject("baseline").put("screenshot", "join-baseline.png"); item.putObject("hidden").put("screenshot", "join-hidden.png");
        return record;
    }
    private Path save(ObjectNode record) throws Exception {
        Path run = root().resolve(record.path("id").asText()); Files.createDirectories(run);
        Files.writeString(run.resolve("run.json"), json.writeValueAsString(record)); return run;
    }

    @Test void restartRetainsRestoreIntentAndDoesNotOperatePhone() throws Exception {
        var before = record("RUNNING", "PENDING"); Path run = save(before);
        var service = service(); var after = service.get(before.path("id").asText());
        assertThat(after.path("status").asText()).isEqualTo("INTERRUPTED");
        assertThat(after.path("restoration").asText()).isEqualTo("PENDING");
        var stored = json.readTree(Files.readString(run.resolve("run.json")));
        assertThat(stored.path("originalSettings")).isEqualTo(before.path("originalSettings"));
        assertThat(stored.path("originalConfig")).isEqualTo(before.path("originalConfig"));
        assertThat(service.hasExecutionOwner()).isFalse(); verifyNoInteractions(adb);
    }

    @Test void stopDuringOwnerReleaseCannotMoveATerminalRecordBackToStopping() throws Exception {
        var record = record("COMPLETED", "RESTORED"); save(record); var service = service();
        String id = record.path("id").asText();
        // execute() publishes its final record before launch() releases activeId in finally.
        org.springframework.test.util.ReflectionTestUtils.setField(service, "activeId", id);
        var after = service.stop(id);
        assertThat(after.path("status").asText()).isEqualTo("COMPLETED");
        assertThat(after.path("revision").asLong()).isEqualTo(3);
        verifyNoInteractions(adb);
    }

    @Test void missingOrInvalidPngCannotReceiveManualPass() throws Exception {
        var record = record("COMPLETED", "RESTORED"); Path run = save(record); var service = service();
        String id = record.path("id").asText();
        assertThatThrownBy(() -> service.review(id, new VisibilityService.Review("join", "PASS", "", 3))).isInstanceOf(RuntimeException.class);
        Files.writeString(run.resolve("join-baseline.png"), "not a png"); Files.writeString(run.resolve("join-hidden.png"), "not a png");
        assertThatThrownBy(() -> service.review(id, new VisibilityService.Review("join", "PASS", "", 3))).isInstanceOf(RuntimeException.class);
        assertThat(service.get(id).path("results").get(0).path("verdict").asText()).isEqualTo("PENDING");
        verifyNoInteractions(adb);
    }

    @Test void genuinePngEvidenceCanReceiveAnExplicitManualDecision() throws Exception {
        var record = record("COMPLETED", "RESTORED"); Path run = save(record); var service = service();
        ImageIO.write(new BufferedImage(640, 480, BufferedImage.TYPE_INT_RGB), "png", run.resolve("join-baseline.png").toFile());
        ImageIO.write(new BufferedImage(640, 480, BufferedImage.TYPE_INT_RGB), "png", run.resolve("join-hidden.png").toFile());
        var after = service.review(record.path("id").asText(), new VisibilityService.Review("join", "PASS", "human checked", 3));
        assertThat(after.path("results").get(0).path("verdict").asText()).isEqualTo("PASS");
        assertThat(after.path("results").get(0).path("note").asText()).isEqualTo("human checked");
        verifyNoInteractions(adb);
    }

    @Test void failedPersistenceMustNotPublishANewRevisionOrManualPass() throws Exception {
        var record = record("COMPLETED", "RESTORED"); Path run = save(record); var service = service();
        ImageIO.write(new BufferedImage(640, 480, BufferedImage.TYPE_INT_RGB), "png", run.resolve("join-baseline.png").toFile());
        ImageIO.write(new BufferedImage(640, 480, BufferedImage.TYPE_INT_RGB), "png", run.resolve("join-hidden.png").toFile());
        // A directory at the staging-file name deterministically fails the write without changing permissions or filling disk.
        Files.createDirectory(run.resolve("run.json.tmp"));
        String id = record.path("id").asText();
        assertThatThrownBy(() -> service.review(id, new VisibilityService.Review("join", "PASS", "not persisted", 3)))
                .isInstanceOf(IllegalStateException.class);
        assertThat(service.get(id).path("revision").asLong()).isEqualTo(3);
        assertThat(service.get(id).path("results").get(0).path("verdict").asText()).isEqualTo("PENDING");
        assertThat(json.readTree(Files.readString(run.resolve("run.json"))).path("revision").asLong()).isEqualTo(3);
        verifyNoInteractions(adb);
    }

    @Test void symlinkedRunDirectoryIsNotImportedAsAnEvidenceRecord() throws Exception {
        ObjectNode record = record("COMPLETED", "RESTORED"); Path outside = directory.resolve("external-evidence"); Files.createDirectories(outside);
        Files.writeString(outside.resolve("run.json"), json.writeValueAsString(record)); Files.createDirectories(root());
        Files.createSymbolicLink(root().resolve(record.path("id").asText()), outside);
        assertThat(service().list()).isEmpty(); verifyNoInteractions(adb);
    }

    @Test void symlinkedRunJsonIsNotImportedAsAnEvidenceRecord() throws Exception {
        ObjectNode record = record("COMPLETED", "RESTORED"); Path outside = directory.resolve("external-run.json");
        Files.writeString(outside, json.writeValueAsString(record)); Path run = root().resolve(record.path("id").asText()); Files.createDirectories(run);
        Files.createSymbolicLink(run.resolve("run.json"), outside);
        assertThat(service().list()).isEmpty(); verifyNoInteractions(adb);
    }

    @Test void replacingRunDirectoryWithSymlinkCannotServeOutsideFiles() throws Exception {
        var record = record("COMPLETED", "RESTORED"); Path run = save(record); var service = service();
        Files.writeString(run.resolve("join-baseline.log"), "outside fixture evidence");
        Path external = directory.resolve("moved-run"); Files.move(run, external); Files.createSymbolicLink(run, external);
        assertThatThrownBy(() -> service.file(record.path("id").asText(), "join-baseline.log")).isInstanceOf(RuntimeException.class);
    }

    private VisibilityDevice.Profile profile() {
        return new VisibilityDevice.Profile("fixture game", "fixture entry", "example.fixture", "fixture-device", 640, 480,
                Map.of("exit", new VisibilityDevice.Point(20, 20), "debug", new VisibilityDevice.Point(40, 20),
                       "join", new VisibilityDevice.Point(60, 20), "ready", new VisibilityDevice.Point(80, 20),
                       "settings", new VisibilityDevice.Point(100, 20)), 0xffff00, 3);
    }
    private String clock(String wall, String uptime) { return wall + "\n" + uptime + " 0.00\n00000000-0000-0000-0000-000000000001\n"; }

    @Test void futureTimestampLogsCannotBeUsedAfterDeviceClockRollback() {
        when(adb.raw(anyList())).thenAnswer(invocation -> {
            List<String> args = invocation.getArgument(0);
            return new AdbClient.ExecResult(0, args.contains("pidof") ? "7\n" : args.contains("logcat") ? pair("200.000000", "201.000000") : clock("100.000000", "10.000000"), "");
        });
        var device = new VisibilityDevice(adb, "fixture-device", profile(), directory, () -> {}, stage -> {});
        BigDecimal start = device.clock();
        try { assertThat(VisibilityEvidence.config(device.logs(), start)).isNull(); }
        catch (IllegalStateException rejected) { assertThat(rejected.getMessage()).containsAnyOf("时间", "时钟"); }
        verify(adb, never()).tap(anyString(), anyInt(), anyInt());
    }

    @Test void foregroundMismatchPreventsCoordinateTap() {
        when(adb.raw(anyList())).thenReturn(new AdbClient.ExecResult(0, "mCurrentFocus=Window{a u0 example.other/.Activity}", ""));
        var device = new VisibilityDevice(adb, "fixture-device", profile(), directory, () -> {}, stage -> {});
        assertThatThrownBy(() -> device.role("exit")).isInstanceOf(IllegalStateException.class);
        verify(adb, never()).tap(anyString(), anyInt(), anyInt());
        verify(adb, never()).screencap(anyString(), anyString());
    }
}
