package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.api.*;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

class PerfStartConfirmationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String MG = "12345678901234567890123456789012345678";
    private static final String BODY = "{\"mg_id\":" + MG + ",\"app_id\":\"fictional-app\",\"event\":\"game_start\",\"timestamp\":1,\"data\":{\"room_id\":\"fictional-room\",\"must_not_replay\":true}}";
    private static final String URL = "http://127.0.0.1:18799/v1/app/server/push_event?captured=yes";
    @TempDir Path dir;

    @Test void applicableIsLimitedToObservedFailedStartAndNeverMasksAssertionFailures() {
        assertThat(PerfStartConfirmation.applicable(start(URL, BODY, "100500", "POST", "[]"))).isTrue();
        for (ApiExec rejected : List.of(start(URL, BODY, "0", "POST", "[]"),
                start(URL, BODY, "100903", "POST", "[]"), start(URL, BODY, "100500", "GET", "[]"),
                start(URL, BODY.replace("game_start", "room_clear"), "100500", "POST", "[]"),
                start(URL.replace("push_event", "unrelated"), BODY, "100500", "POST", "[]"),
                start(URL, BODY, "100500", "POST", "[{\"ok\":false}]"),
                start(URL, BODY, "100500", "POST", "malformed"),
                start(URL, BODY.replace("\"room_id\":\"fictional-room\"", "\"room_id\":null"), "100500", "POST", "[]")))
            assertThat(PerfStartConfirmation.applicable(rejected)).as(rejected.reqBody()).isFalse();
        assertThat(PerfStartConfirmation.applicable(null)).isFalse();
    }

    @Test void queryUsesActualIdentityAndUrlButClearsEveryStartOnlyOperation() throws Exception {
        var auth = new ApiRequestOptions.Auth("TEMPLATE", null, null, null, null, null, null,
                null, null, null, null, "Bearer {{token}}");
        var transport = new ApiRequestOptions.Transport("NEVER", "DIRECT", null, null, "OFF", 8192);
        var rows = List.of(new ApiRequestOptions.HeaderRow("X-Fixture", "{{header}}", true));
        var options = new ApiRequestOptions("JSON", List.of(new ApiRequestOptions.Param("captured", "must-not-append", true)),
                auth, List.of(new ApiExtractor("must-not-write", "JSON", "/data", true)),
                List.of(new ApiRequestOptions.Param("must-not-send", "yes", true)), transport, true,
                new ApiRequestOptions.FileBody("must-not-read", "private.bin", "application/octet-stream"),
                List.of(new ApiRequestOptions.FilePart("private", "FILE", null, "must-not-read", null, null, true)), rows);
        var source = spec("http://127.0.0.1/wrong", "{}", options);
        var query = PerfStartConfirmation.query(source, start(URL, BODY, "100500", "POST", "[]"));
        assertThat(query.url()).isEqualTo(URL);
        assertThat(query.method()).isEqualTo("POST"); assertThat(query.timeoutOrDefault()).isEqualTo(2000);
        assertThat(query.expectStatus()).isEqualTo("200"); assertThat(query.expectCode()).isEqualTo("0"); assertThat(query.asserts()).isNull();
        assertThat(query.options().auth()).isSameAs(auth); assertThat(query.options().transport()).isSameAs(transport);
        assertThat(query.options().headerRows()).isEqualTo(rows);
        assertThat(query.options().params()).isEmpty(); assertThat(query.options().extractors()).isEmpty();
        assertThat(query.options().fields()).isEmpty(); assertThat(query.options().fileBody()).isNull(); assertThat(query.options().parts()).isNull();
        JsonNode body = JSON.readTree(query.body().replace("{{$timestampMs}}", "0"));
        assertThat(body.path("mg_id").asText()).isEqualTo(MG); assertThat(body.path("mg_id").isIntegralNumber()).isTrue();
        assertThat(body.path("event").asText()).isEqualTo("room_info");
        assertThat(body.path("data").size()).isEqualTo(1); assertThat(body.toString()).doesNotContain("must_not_replay");
        assertThat(query.body()).contains("\"timestamp\":{{$timestampMs}}");
    }

    @Test void statusNeverEquatesAnEmptySuccessEnvelopeOrOtherStateWithPlaying() {
        for (String value : List.of("PLAYING", "PENDING", "WATING"))
            assertThat(PerfStartConfirmation.status(response("PASS", 200, "{\"ret_code\":0,\"data\":{\"status\":\"" + value + "\"}}"))).isEqualTo(value);
        for (String body : List.of("{\"ret_code\":0,\"data\":{}}", "{\"ret_code\":\"0\",\"data\":{\"status\":\"PLAYING\"}}",
                "{\"ret_code\":1,\"data\":{\"status\":\"PLAYING\"}}", "{\"code\":0,\"data\":{\"status\":\"PLAYING\"}}",
                "{\"ret_code\":0,\"data\":{\"status\":\"WAITING\"}}", "{\"ret_code\":0,\"data\":{\"status\":\"playing\"}}",
                "{\"ret_code\":0,\"data\":{\"status\":1}}", "{\"ret_code\":0,\"data\":{\"status\":\"PLAYING\"}} trailing",
                "{\"ret_code\":0,\"ret_code\":1,\"data\":{\"status\":\"PLAYING\"}}", "not-json"))
            assertThat(PerfStartConfirmation.status(response("PASS", 200, body))).as(body).isEqualTo("UNKNOWN");
        assertThat(PerfStartConfirmation.status(response("FAIL", 200, "{\"ret_code\":0,\"data\":{\"status\":\"PLAYING\"}}"))).isEqualTo("UNKNOWN");
        assertThat(PerfStartConfirmation.status(response("PASS", 500, "{\"ret_code\":0,\"data\":{\"status\":\"PLAYING\"}}"))).isEqualTo("UNKNOWN");
    }

    @Test void baselineIsPureAndRequiresExactTargetAndAllActualIdentities() throws Exception {
        var source = spec(URL, BODY, null); var environment = environment();
        var baseline = PerfStartConfirmation.baselineQuery(source, environment, Map.of());
        assertThat(baseline).isNotNull();
        assertThat(PerfStartConfirmation.sameRoom(baseline, start(URL, BODY, "100500", "POST", "[]"))).isTrue();
        for (String changed : List.of(BODY.replace(MG, MG + "9"), BODY.replace("fictional-app", "other-app"),
                BODY.replace("fictional-room", "other-room"), BODY.replace("\"app_id\":\"fictional-app\",", "")))
            assertThat(PerfStartConfirmation.sameRoom(baseline, start(URL, changed, "100500", "POST", "[]"))).isFalse();
        for (String changedUrl : List.of(URL.replace("18799", "18800"), URL.replace("captured=yes", "captured=no"),
                URL.replace("127.0.0.1", "localhost"), URL.replace("/v1/", "/v2/"), URL.replace("http:", "https:")))
            assertThat(PerfStartConfirmation.sameRoom(baseline, start(changedUrl, BODY, "100500", "POST", "[]"))).isFalse();
    }

    @Test void scriptsCannotRewriteAReadOnlyQueryBackIntoAStart() {
        var auth = new ApiRequestOptions.Auth("SCRIPT", null, null, null, null, null, null, null, null, null,
                "pm.request.body.update('{\"event\":\"game_start\"}');", null);
        var source = spec(URL, BODY, new ApiRequestOptions("JSON", null, auth, null));
        assertThat(PerfStartConfirmation.baselineQuery(source, environment(), Map.of())).isNull();
        assertThatThrownBy(() -> PerfStartConfirmation.query(source, start(URL, BODY, "100500", "POST", "[]")))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test void loopbackQueryReusesFrozenSigningEnvironmentAndSignsFreshActualBody() throws Exception {
        var wires = new CopyOnWriteArrayList<Map<String,String>>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/app/server/push_event", exchange -> {
            wires.add(Map.of("body", new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8),
                    "authorization", Objects.toString(exchange.getRequestHeaders().getFirst("Authorization"), ""),
                    "x-frozen", Objects.toString(exchange.getRequestHeaders().getFirst("X-Frozen"), ""),
                    "query", Objects.toString(exchange.getRequestURI().getRawQuery(), "")));
            byte[] response = "{\"ret_code\":0,\"data\":{\"status\":\"PLAYING\"}}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, response.length); exchange.getResponseBody().write(response); exchange.close();
        });
        server.start();
        try {
            String actualUrl = "http://127.0.0.1:" + server.getAddress().getPort() + "/v1/app/server/push_event?captured=yes";
            var rows = List.of(new ApiRequestOptions.HeaderRow("X-Frozen", "{{header}}", true));
            var options = new ApiRequestOptions("JSON", List.of(new ApiRequestOptions.Param("captured", "must-not-duplicate", true)),
                    null, List.of(new ApiExtractor("must-not-write", "JSON", "/data", true)), null,
                    new ApiRequestOptions.Transport("NEVER", "DIRECT", null, null, "OFF", 8192), true, rows);
            var source = spec("http://127.0.0.1/wrong", BODY, options);
            var queried = PerfStartConfirmation.query(source, start(actualUrl, BODY, "100500", "POST", "[]"));
            var repository = new ApiRepository(new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dir.resolve("api.db"))));
            var runner = new ApiRunner(repository, new CodeDictionary(repository), "");
            long before = Instant.now().toEpochMilli();
            ApiExec result = runner.executeWithEnvironment(queried, environment(), null, null, 0, 0);
            assertThat(result.verdict()).as(result.reason()).isEqualTo("PASS");
            assertThat(PerfStartConfirmation.status(result)).isEqualTo("PLAYING"); assertThat(wires).hasSize(1);
            var wire = wires.getFirst(); JsonNode body = JSON.readTree(wire.get("body"));
            assertThat(body.path("timestamp").isIntegralNumber()).isTrue();
            assertThat(body.path("timestamp").asLong()).isBetween(before, Instant.now().toEpochMilli());
            assertThat(body.path("mg_id").asText()).isEqualTo(MG); assertThat(body.path("event").asText()).isEqualTo("room_info");
            assertThat(wire.get("x-frozen")).isEqualTo("frozen-header"); assertThat(wire.get("query")).isEqualTo("captured=yes");
            var matcher = java.util.regex.Pattern.compile("timestamp=\"([0-9]+)\"").matcher(wire.get("authorization"));
            assertThat(matcher.find()).isTrue();
            Mac mac = Mac.getInstance("HmacSHA1"); mac.init(new SecretKeySpec("FICTIONAL_CONFIRM_SECRET".getBytes(StandardCharsets.UTF_8), "HmacSHA1"));
            String input = "fictional-app\n" + matcher.group(1) + "\nfixture-nonce\n" + wire.get("body") + "\n";
            assertThat(wire.get("authorization")).endsWith("signature=\"" + HexFormat.of().formatHex(mac.doFinal(input.getBytes(StandardCharsets.UTF_8))) + "\"");
        } finally { server.stop(0); }
    }

    static ApiSpec spec(String url, String body, ApiRequestOptions options) {
        return new ApiSpec(2L, "fictional-start", "POST", url, "{}", body, "start-only", "200", "999",
                9000, false, true, 3L, "[{\"path\":\"must_not_apply\",\"op\":\"exists\"}]", options);
    }
    static ApiRequestEngine.Environment environment() {
        return new ApiRequestEngine.Environment(1, "frozen", "2026-10-23T00:00:00Z",
                new ApiVariables.VarSet(List.of(), List.of(new ApiVariables.Var("header", "frozen-header")), List.of()),
                new ApiSigner.Config(true, "fictional-app", "FICTIONAL_CONFIRM_SECRET", "fixture-nonce", null), true, "");
    }
    static ApiExec start(String url, String body, String code, String method, String assertions) {
        return new ApiExec(null, null, 2L, "fictional", 1, 1, method, url, 200, code, "fictional", "FAIL",
                "返回码不符", 1L, "{}", "{}", "{}", body, null, "2026-10-23T00:00:00Z", assertions, "{}");
    }
    static ApiExec response(String verdict, int status, String body) {
        return new ApiExec(null, null, 2L, "fictional", 1, 1, "POST", URL, status, "0", "fictional", verdict,
                null, 1L, body, "{}", "{}", "{}", null, "2026-10-23T00:00:00Z", "[]", "{}");
    }
}
