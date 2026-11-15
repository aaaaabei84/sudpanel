package com.sudpanel.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.config.AppearanceSettingsService;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class AppearanceControllerTest {
    @TempDir Path dir;
    private AppearanceSettingsService service;
    private MockMvc mvc;
    private String valid;

    @BeforeEach void setup() throws Exception {
        var jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dir.resolve("controller.sqlite")));
        service = new AppearanceSettingsService(jdbc);
        mvc = MockMvcBuilders.standaloneSetup(new AppearanceController(service))
                .setControllerAdvice(new GlobalExceptionHandler()).build();
        valid = "{\"expectedRevision\":0,\"settings\":"
                + new ObjectMapper().writeValueAsString(AppearanceSettingsService.DEFAULTS) + "}";
    }

    @Test void realRequestRemoteAddressAllowsIpv4AndIpv6LoopbackAndIgnoresForwardedHeaders() throws Exception {
        for (String address : List.of("127.0.0.1", "127.8.9.10", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1")) {
            mvc.perform(get("/api/appearance").with(request -> { request.setRemoteAddr(address); return request; })
                            .header("X-Forwarded-For", "192.0.2.17").header("Forwarded", "for=192.0.2.17"))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(0))
                    .andExpect(jsonPath("$.configured").value(false))
                    .andExpect(jsonPath("$.settings.mode").value("system"))
                    .andExpect(jsonPath("$.settings.surfaceOpacity").value(45))
                    .andExpect(jsonPath("$.background").value(org.hamcrest.Matchers.nullValue()))
                    .andExpect(jsonPath("$.warning").doesNotExist());
        }
        mvc.perform(put("/api/appearance").with(request -> { request.setRemoteAddr("::1"); return request; })
                        .contentType("application/json").content(valid))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.configured").value(true));
        assertThat(service.read().revision()).isEqualTo(1);
    }

    @Test void nonLoopbackOrInvalidRemoteAddressCannotReadOrWriteEvenWithForgedProxyHeaders() throws Exception {
        for (String address : new String[]{"192.0.2.7", "10.0.0.4", "2001:db8::1", "0.0.0.0", "::",
                "localhost", "127.0.0.1.example.invalid", "", null}) {
            mvc.perform(get("/api/appearance").with(request -> { request.setRemoteAddr(address); return request; })
                            .header("X-Forwarded-For", "127.0.0.1").header("X-Real-IP", "127.0.0.1")
                            .header("Forwarded", "for=127.0.0.1"))
                    .andExpect(status().isForbidden()).andExpect(jsonPath("$.message").value("外观设置仅允许本机访问"));
            mvc.perform(put("/api/appearance").with(request -> { request.setRemoteAddr(address); return request; })
                            .header("X-Forwarded-For", "127.0.0.1").header("Forwarded", "for=127.0.0.1")
                            .contentType("application/json").content(valid))
                    .andExpect(status().isForbidden());
        }
        assertThat(service.read().revision()).isZero();
        assertThat(service.read().configured()).isFalse();
    }

    @Test void malformedAndInjectedRequestsAre400AndStaleCasIs409WithoutChangingSavedSettings() throws Exception {
        for (String invalid : List.of("{}", "not-json", valid.replace("#2563eb", "#123456; display:none"),
                valid.replace("\"blur\":20", "\"blur\":20.5"),
                valid.replace("\"reducedEffects\":false", "\"reducedEffects\":\"false\""),
                valid.replace("\"expectedRevision\":0", "\"expectedRevision\":0,\"expectedRevision\":0"))) {
            mvc.perform(put("/api/appearance").contentType("application/json").content(invalid))
                    .andExpect(status().isBadRequest());
        }
        assertThat(service.read().revision()).isZero();
        mvc.perform(put("/api/appearance").contentType("application/json").content(valid))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1));
        mvc.perform(put("/api/appearance").contentType("application/json").content(valid))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.message").value("外观设置已被其他窗口更新，请重新读取后再保存"));
        assertThat(service.read().revision()).isEqualTo(1);
    }

    @Test void backgroundImageIsHashBoundLoopbackOnlyAndHasPrivateNonSniffableHeaders() throws Exception {
        var bytes = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(8, 6, java.awt.image.BufferedImage.TYPE_INT_RGB), "png", bytes);
        byte[] png = bytes.toByteArray();
        var request = new ObjectMapper().readTree(valid);
        ((com.fasterxml.jackson.databind.node.ObjectNode) request).set("background", new ObjectMapper().valueToTree(java.util.Map.of(
                "action", "REPLACE", "dataUrl", "data:image/png;base64," + java.util.Base64.getEncoder().encodeToString(png))));
        mvc.perform(put("/api/appearance").contentType("application/json").content(request.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.background.contentType").value("image/png"));
        String sha = service.read().background().sha256();
        mvc.perform(get("/api/appearance/background").param("sha256", sha))
                .andExpect(status().isOk()).andExpect(content().bytes(png)).andExpect(content().contentType("image/png"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("Cache-Control", org.hamcrest.Matchers.containsString("private")))
                .andExpect(header().string("Cache-Control", org.hamcrest.Matchers.not(org.hamcrest.Matchers.containsString("public"))));
        mvc.perform(get("/api/appearance/background").param("sha256", "f".repeat(64))).andExpect(status().isNotFound());
        mvc.perform(get("/api/appearance/background").param("sha256", "invalid")).andExpect(status().isBadRequest());
        mvc.perform(get("/api/appearance/background").param("sha256", sha)
                        .with(remote -> { remote.setRemoteAddr("192.0.2.19"); return remote; }).header("X-Forwarded-For", "127.0.0.1"))
                .andExpect(status().isForbidden());
    }
}
