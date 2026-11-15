package com.sudpanel.backup;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.api.ApiRepository;
import com.sudpanel.config.AppearanceSettingsService;
import com.sudpanel.web.AppearanceController;
import com.sudpanel.web.GlobalExceptionHandler;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class AppearanceBackupRestoreTest {
    @TempDir Path dir;

    @Test void completeBackupAndRealOfflineRestorePreserveAppearanceAndStageFilterBlocksPut() throws Exception {
        Path db = dir.resolve("platform.sqlite");
        var jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + db));
        new ApiRepository(jdbc);
        var appearance = new AppearanceSettingsService(jdbc);
        var gate = new MaintenanceGate();
        var maintenance = new MaintenanceService(jdbc, db, gate, () -> false);
        var dark = new AppearanceSettingsService.Settings(1, "dark", "#112233", "#334455", "#556677",
                80, 12, 18, 35, true);
        var imageBytes = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(8, 6, java.awt.image.BufferedImage.TYPE_INT_RGB), "png", imageBytes);
        byte[] png = imageBytes.toByteArray();
        var json = new ObjectMapper();
        var saved = appearance.save(json.writeValueAsString(java.util.Map.of("expectedRevision", 0, "settings", dark,
                "background", java.util.Map.of("action", "REPLACE", "dataUrl", "data:image/png;base64," + java.util.Base64.getEncoder().encodeToString(png)))));
        var backup = maintenance.backup();
        assertThat(backup.counts()).containsEntry("ui_appearance", 1L);
        appearance.save(json.writeValueAsString(java.util.Map.of("expectedRevision", 1, "settings", AppearanceSettingsService.DEFAULTS,
                "background", java.util.Map.of("action", "REMOVE"))));
        assertThat(appearance.read().background()).isNull();
        var preview = maintenance.preview(Files.readAllBytes(maintenance.backupFile(backup.id())));
        assertThat(preview.counts()).containsEntry("ui_appearance", 1L);
        maintenance.stage(preview.id(), preview.sha256());
        var mvc = MockMvcBuilders.standaloneSetup(new AppearanceController(appearance))
                .setControllerAdvice(new GlobalExceptionHandler())
                .addFilters(new MaintenanceWriteFilter(gate, maintenance)).build();
        mvc.perform(get("/api/appearance")).andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(2));
        String payload = "{\"expectedRevision\":2,\"settings\":" + new ObjectMapper().writeValueAsString(dark) + "}";
        mvc.perform(put("/api/appearance").contentType("application/json").content(payload))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.message").value("已安排数据库恢复，请重启完成或先撤销恢复stage"));
        assertThat(appearance.read().revision()).isEqualTo(2);
        try (var restored = OfflineRestore.open(db)) {
            var restoredAppearance = new AppearanceSettingsService(new JdbcTemplate(restored));
            assertThat(restoredAppearance.read()).isEqualTo(saved);
            assertThat(restoredAppearance.background(saved.background().sha256()).data()).isEqualTo(png);
        }
        assertThat(maintenance.restoreStatus()).containsEntry("staged", false);
        assertThat(maintenance.restoreStatus().get("lastResult").toString()).contains("RESTORED");
    }
}
