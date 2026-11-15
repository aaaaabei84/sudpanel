package com.sudpanel.perf;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.api.ApiExec;
import com.sudpanel.api.ApiRequestEngine;
import com.sudpanel.api.ApiRequestOptions;
import com.sudpanel.api.ApiSpec;
import java.math.BigDecimal;
import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** Read-only confirmation of actual game_start effects for 0 and ambiguous 100500 acknowledgements. */
public final class PerfStartConfirmation {
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
    private PerfStartConfirmation() { }

    public static boolean applicable(ApiExec start) {
        if (start == null || !(ApiExec.PASS.equals(start.verdict()) && "0".equals(start.respCode())
                || ApiExec.FAIL.equals(start.verdict()) && "100500".equals(start.respCode()))
                || !Integer.valueOf(200).equals(start.httpStatus()) || !"POST".equals(start.method())
                || !pushEndpoint(start.url())
                || start.error() != null && !start.error().isBlank()) return false;
        try {
            if (start.assertsResult() != null && !start.assertsResult().isBlank()) {
                JsonNode assertions = JSON.readTree(start.assertsResult());
                if (assertions == null || !assertions.isArray()) return false;
                for (JsonNode assertion : assertions)
                    if (!assertion.path("ok").isBoolean() || !assertion.path("ok").booleanValue()) return false;
            }
            JsonNode body = JSON.readTree(start.reqBody());
            return startBody(body);
        } catch (Exception invalid) { return false; }
    }

    public static ApiSpec query(ApiSpec source, ApiExec start) {
        if (source == null || !applicable(start) || scripted(source))
            throw new IllegalArgumentException("该开局结果不适用只读房态确认");
        try {
            JsonNode actual = JSON.readTree(start.reqBody());
            return queryFromBody(source, start.url(), actual);
        } catch (Exception invalid) {
            throw new IllegalArgumentException("无法构造只读房态确认请求", invalid);
        }
    }

    /** Build the target before starting, without issuing any request or mutating saved variables. */
    public static ApiSpec baselineQuery(ApiSpec source, ApiRequestEngine.Environment environment,
                                       Map<String,String> identity) {
        if (source == null || environment == null || !"POST".equalsIgnoreCase(source.method() == null ? "" : source.method().trim())) return null;
        var options = source.options();
        // A script may rewrite room_info into game_start; pure signing cannot be inferred from source text.
        if (options != null && (options.auth() != null && "SCRIPT".equals(options.auth().type())
                || options.fileBody() != null || options.parts() != null && !options.parts().isEmpty()
                || options.bodyType() != null && !Set.of("JSON", "RAW").contains(options.bodyType()))) return null;
        try (var built = ApiRequestEngine.build(source, environment, identity, Map.of(), Map.of())) {
            if (!built.unresolved().isEmpty() || !pushEndpoint(built.url())) return null;
            JsonNode body = JSON.readTree(built.body());
            if (!startBody(body)) return null;
            return queryFromBody(source, built.url(), body);
        } catch (Exception unsupported) { return null; }
    }

    /** No confirmation may migrate from the pre-start target to another endpoint or room. */
    public static boolean sameRoom(ApiSpec baseline, ApiExec start) {
        if (baseline == null || start == null || baseline.url() == null || start.url() == null) return false;
        try {
            URI before = URI.create(baseline.url()), after = URI.create(start.url());
            if (!before.equals(after)) return false;
            JsonNode expected = JSON.readTree(baseline.body().replace("{{$timestampMs}}", "0"));
            JsonNode actual = JSON.readTree(start.reqBody());
            return "room_info".equals(expected.path("event").textValue()) && startBody(actual)
                    && Objects.equals(expected.get("mg_id"), actual.get("mg_id"))
                    && Objects.equals(expected.get("app_id"), actual.get("app_id"))
                    && Objects.equals(expected.path("data").get("room_id"), actual.path("data").get("room_id"));
        } catch (Exception invalid) { return false; }
    }

    private static ApiSpec queryFromBody(ApiSpec source, String url, JsonNode actual) throws Exception {
        var body = JSON.createObjectNode();
        body.set("mg_id", actual.get("mg_id").deepCopy());
        if (actual.has("app_id")) body.set("app_id", actual.get("app_id").deepCopy());
        body.put("event", "room_info");
        body.put("timestamp", "{{$timestampMs}}");
        body.putObject("data").set("room_id", actual.path("data").get("room_id").deepCopy());
        var old = source.options();
        var options = new ApiRequestOptions("JSON", List.of(), old == null ? null : old.auth(),
                List.of(), List.of(), old == null ? null : old.transport(),
                old == null ? null : old.strictVariables(), null, null,
                old == null ? null : old.headerRows());
        String template = JSON.writeValueAsString(body).replace("\"{{$timestampMs}}\"", "{{$timestampMs}}");
        return new ApiSpec(source.id(), "开局确认（只读房态）", "POST", url, source.headers(), template,
                null, "200", "0", Math.min(2000, source.timeoutOrDefault()),
                source.insecure(), true, source.groupId(), null, options);
    }

    public static String status(ApiExec queried) {
        if (queried == null || !ApiExec.PASS.equals(queried.verdict()) || queried.httpStatus() == null
                || queried.httpStatus() < 200 || queried.httpStatus() >= 300) return "UNKNOWN";
        try {
            JsonNode body = JSON.readTree(queried.respBody());
            if (body == null || !body.isObject() || !body.path("ret_code").isNumber()
                    || body.path("ret_code").decimalValue().compareTo(BigDecimal.ZERO) != 0
                    || !body.path("data").isObject()) return "UNKNOWN";
            String status = body.path("data").path("status").textValue();
            return status != null && Set.of("PLAYING", "PENDING", "WATING").contains(status) ? status : "UNKNOWN";
        } catch (Exception invalid) { return "UNKNOWN"; }
    }

    private static boolean identity(JsonNode value) {
        return value != null && (value.isIntegralNumber()
                || value.isTextual() && !value.textValue().isBlank() && !value.textValue().contains("{{"));
    }

    private static boolean startBody(JsonNode body) {
        return body != null && body.isObject() && "game_start".equals(body.path("event").textValue())
                && identity(body.get("mg_id")) && body.path("data").isObject()
                && identity(body.path("data").get("room_id"))
                && (!body.has("app_id") || identity(body.get("app_id")));
    }

    private static boolean scripted(ApiSpec source) {
        return source.options() != null && source.options().auth() != null
                && "SCRIPT".equals(source.options().auth().type());
    }

    private static boolean pushEndpoint(String value) {
        try {
            URI uri = URI.create(value);
            return ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()))
                    && uri.getHost() != null && uri.getRawPath() != null && uri.getRawPath().endsWith("/push_event");
        } catch (Exception invalid) { return false; }
    }
}
