package com.sudpanel.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.zip.CRC32;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.web.server.ResponseStatusException;

class AppearanceBackgroundTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    @TempDir Path dir;
    private JdbcTemplate jdbc;
    private AppearanceSettingsService service;

    @BeforeEach void setup() {
        jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dir.resolve("background.sqlite")));
        service = new AppearanceSettingsService(jdbc);
    }

    static byte[] image(String format) throws Exception {
        var image = new BufferedImage(16, 12, BufferedImage.TYPE_INT_RGB);
        image.setRGB(3, 4, 0x0088bb);
        var bytes = new ByteArrayOutputStream();
        assertThat(ImageIO.write(image, format, bytes)).isTrue();
        return bytes.toByteArray();
    }

    private String request(long revision, Object background) throws Exception {
        ObjectNode root = JSON.createObjectNode();
        root.put("expectedRevision", revision);
        root.set("settings", JSON.valueToTree(AppearanceSettingsService.DEFAULTS));
        if (background != null) root.set("background", JSON.valueToTree(background));
        return root.toString();
    }

    private Map<String, String> replace(byte[] data, String type) {
        return Map.of("action", "REPLACE", "dataUrl", "data:" + type + ";base64," + Base64.getEncoder().encodeToString(data));
    }

    private String changedRequest(long revision, Object background) throws Exception {
        ObjectNode root = (ObjectNode) JSON.readTree(request(revision, background));
        ((ObjectNode) root.get("settings")).put("mode", "dark");
        return root.toString();
    }

    @Test void migratesLegacyAppearanceTableIdempotentlyWithoutChangingItsRow() throws Exception {
        jdbc.execute("DROP TABLE ui_appearance");
        jdbc.execute("CREATE TABLE ui_appearance(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL CHECK(revision>=1),payload TEXT NOT NULL)");
        String original = JSON.writeValueAsString(AppearanceSettingsService.DEFAULTS);
        jdbc.update("INSERT INTO ui_appearance VALUES(1,7,?)", original);
        for (int i = 0; i < 3; i++) {
            var migrated = new AppearanceSettingsService(jdbc).read();
            assertThat(migrated.revision()).isEqualTo(7);
            assertThat(migrated.background()).isNull();
            assertThat(migrated.settings()).isEqualTo(AppearanceSettingsService.DEFAULTS);
            assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance", String.class)).isEqualTo(original);
        }
        assertThat(jdbc.queryForList("PRAGMA table_info(ui_appearance)").stream().map(row -> row.get("name")))
                .contains("background_data", "background_content_type", "background_sha256");
    }

    @Test void pngAndJpegArePersistedExactlyAndOmittedOrNullBackgroundKeepsImage() throws Exception {
        assertThat(service.read().background()).isNull();
        byte[] png = image("png");
        var saved = service.save(request(0, replace(png, "image/png")));
        assertThat(saved.background().contentType()).isEqualTo("image/png");
        assertThat(saved.background().sha256()).matches("[0-9a-f]{64}");
        assertThat(service.background(saved.background().sha256()).data()).isEqualTo(png);
        var kept = service.save(request(1, null));
        assertThat(kept.background()).isEqualTo(saved.background());
        ObjectNode explicitNull = (ObjectNode) JSON.readTree(request(2, null));
        explicitNull.putNull("background");
        assertThat(service.save(explicitNull.toString()).background()).isEqualTo(saved.background());
        byte[] jpeg = image("jpeg");
        var replaced = service.save(request(3, replace(jpeg, "image/jpeg")));
        assertThat(replaced.background().contentType()).isEqualTo("image/jpeg");
        assertThat(service.background(replaced.background().sha256()).data()).isEqualTo(jpeg);
        assertThat(new AppearanceSettingsService(jdbc).read()).isEqualTo(replaced);
    }

    @Test void invalidImageAndOperationNeverChangeSettingsRevisionOrPreviousImage() throws Exception {
        byte[] original = image("png");
        var saved = service.save(request(0, replace(original, "image/png")));
        List<Object> invalid = new ArrayList<>(List.of(
                Map.of("action", "REPLACE", "dataUrl", "data:image/svg+xml;base64,PHN2Zy8+"),
                Map.of("action", "REPLACE", "dataUrl", "data:image/webp;base64,UklGRg=="),
                Map.of("action", "REPLACE", "dataUrl", "https://example.invalid/picture.png"),
                Map.of("action", "REPLACE", "dataUrl", "data:image/png;base64,%%%"),
                Map.of("action", "REPLACE", "dataUrl", "data:image/png;base64,"),
                Map.of("action", "REPLACE"), Map.of("action", "UNKNOWN"),
                Map.of("action", "REMOVE", "dataUrl", "unused"),
                replace(image("jpeg"), "image/png"), replace(image("png"), "image/jpeg"),
                replace(Arrays.copyOf(original, original.length - 8), "image/png"),
                replace(Arrays.copyOf(image("jpeg"), 40), "image/jpeg"),
                replace(Arrays.copyOf(original, AppearanceSettingsService.BACKGROUND_LIMIT + 1), "image/png"),
                replace(advertisedSize(original, 8193, 1), "image/png"),
                replace(advertisedSize(original, 6000, 5000), "image/png"),
                replace("<svg xmlns=\"http://www.w3.org/2000/svg\"/>".getBytes(java.nio.charset.StandardCharsets.UTF_8), "image/png")));
        for (Object operation : invalid) {
            assertThatThrownBy(() -> service.save(changedRequest(1, operation))).isInstanceOf(IllegalArgumentException.class);
            assertThat(service.read()).isEqualTo(saved);
            assertThat(service.background(saved.background().sha256()).data()).isEqualTo(original);
        }
    }

    private byte[] advertisedSize(byte[] png, int width, int height) {
        byte[] changed = png.clone();
        ByteBuffer.wrap(changed).putInt(16, width).putInt(20, height);
        CRC32 crc = new CRC32();
        crc.update(changed, 12, 17);
        ByteBuffer.wrap(changed).putInt(29, (int) crc.getValue());
        return changed;
    }

    @Test void staleCasAndDatabaseFailureKeepSettingsAndImageTogetherThenRemoveClearsAllImageColumns() throws Exception {
        byte[] original = image("png");
        var saved = service.save(request(0, replace(original, "image/png")));
        for (Object operation : List.of(Map.of("action", "REMOVE"), replace(image("jpeg"), "image/jpeg"))) {
            assertThatThrownBy(() -> service.save(changedRequest(0, operation))).isInstanceOfSatisfying(ResponseStatusException.class,
                    error -> assertThat(error.getStatusCode().value()).isEqualTo(409));
            assertThat(service.read()).isEqualTo(saved);
            assertThat(service.background(saved.background().sha256()).data()).isEqualTo(original);
        }
        jdbc.execute("CREATE TRIGGER appearance_fail BEFORE UPDATE ON ui_appearance BEGIN SELECT RAISE(ABORT,'fixture'); END");
        assertThatThrownBy(() -> service.save(changedRequest(1, Map.of("action", "REMOVE"))))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
        assertThat(service.read()).isEqualTo(saved);
        jdbc.execute("DROP TRIGGER appearance_fail");
        var removed = service.save(changedRequest(1, Map.of("action", "REMOVE")));
        assertThat(removed.revision()).isEqualTo(2);
        assertThat(removed.background()).isNull();
        assertThat(removed.settings().mode()).isEqualTo("dark");
        assertThat(jdbc.queryForMap("SELECT background_data,background_content_type,background_sha256 FROM ui_appearance").values())
                .containsOnlyNulls();
        assertThatThrownBy(() -> service.background(saved.background().sha256())).isInstanceOfSatisfying(ResponseStatusException.class,
                error -> assertThat(error.getStatusCode().value()).isEqualTo(404));
    }

    @Test void damagedStoredImageFallsBackWithoutGetWritingItAndDownloadFailsClosed() throws Exception {
        byte[] original = image("png");
        var saved = service.save(request(0, replace(original, "image/png")));
        byte[] bad = { 1, 2, 3 };
        jdbc.update("UPDATE ui_appearance SET background_data=? WHERE id=1", bad);
        var fallback = service.read();
        assertThat(fallback.background()).isNull();
        assertThat(fallback.warning()).contains("背景图片无效");
        assertThat(fallback.revision()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT background_data FROM ui_appearance", byte[].class)).isEqualTo(bad);
        assertThatThrownBy(() -> service.background(saved.background().sha256())).isInstanceOfSatisfying(ResponseStatusException.class,
                error -> assertThat(error.getStatusCode().value()).isEqualTo(404));
    }
}
