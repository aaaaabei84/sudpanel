package com.sudpanel.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.web.server.ResponseStatusException;

class AppearanceSettingsServiceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    @TempDir Path dir;
    private Path db;
    private JdbcTemplate jdbc;
    private AppearanceSettingsService service;

    @BeforeEach void setup() {
        db = dir.resolve("appearance.sqlite");
        jdbc = connect();
        service = new AppearanceSettingsService(jdbc);
    }

    private JdbcTemplate connect() {
        return new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + db));
    }

    private AppearanceSettingsService.Settings custom(String mode, String accent) {
        return new AppearanceSettingsService.Settings(1, mode, "#001122", "#AABBCC", accent,
                75, 12, 18, 60, true);
    }

    private ObjectNode request(long revision, AppearanceSettingsService.Settings settings) {
        ObjectNode root = JSON.createObjectNode();
        root.put("expectedRevision", revision);
        root.set("settings", JSON.valueToTree(settings));
        return root;
    }

    @Test void migrationIsIdempotentAndDoesNotPretendDefaultsWereSaved() {
        assertThat(service.read()).isEqualTo(new AppearanceSettingsService.Snapshot(
                0, false, AppearanceSettingsService.DEFAULTS, null));
        for (int i = 0; i < 3; i++) assertThat(new AppearanceSettingsService(connect()).read()).isEqualTo(service.read());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ui_appearance", Integer.class)).isZero();
        service.save(0, custom("dark", "#112233"));
        String original = jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class);
        new AppearanceSettingsService(connect());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ui_appearance", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class)).isEqualTo(original);
        assertThatThrownBy(() -> jdbc.update("INSERT INTO ui_appearance(id,revision,payload) VALUES(2,1,'{}')"))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
    }

    @Test void explicitSaveSurvivesReopeningDatabaseAndCanRestoreDefaultValues() {
        var selected = custom("dark", "#336699");
        var saved = service.save(request(0, selected).toString());
        assertThat(saved.revision()).isEqualTo(1);
        assertThat(saved.configured()).isTrue();
        assertThat(saved.warning()).isNull();
        var reopened = new AppearanceSettingsService(connect());
        assertThat(reopened.read()).isEqualTo(saved);
        var defaults = reopened.save(1, AppearanceSettingsService.DEFAULTS);
        assertThat(defaults.revision()).isEqualTo(2);
        assertThat(defaults.configured()).isTrue();
        assertThat(new AppearanceSettingsService(connect()).read()).isEqualTo(defaults);
    }

    @Test void invalidJsonFieldsTypesAndCssValuesNeverChangePersistedRow() {
        service.save(0, custom("dark", "#112233"));
        String stored = jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class);
        List<String> invalid = new ArrayList<>();
        for (String name : List.of("schemaVersion", "mode", "backgroundA", "backgroundB", "accent",
                "surfaceOpacity", "blur", "radius", "shadow", "reducedEffects")) {
            ObjectNode missing = request(1, AppearanceSettingsService.DEFAULTS);
            ((ObjectNode) missing.get("settings")).remove(name);
            invalid.add(missing.toString());
            ObjectNode nullValue = request(1, AppearanceSettingsService.DEFAULTS);
            ((ObjectNode) nullValue.get("settings")).putNull(name);
            invalid.add(nullValue.toString());
        }
        for (String name : List.of("schemaVersion", "surfaceOpacity", "blur", "radius", "shadow")) {
            ObjectNode decimal = request(1, AppearanceSettingsService.DEFAULTS);
            ((ObjectNode) decimal.get("settings")).put(name, 20.5);
            invalid.add(decimal.toString());
            ObjectNode numericString = request(1, AppearanceSettingsService.DEFAULTS);
            ((ObjectNode) numericString.get("settings")).put(name, "20");
            invalid.add(numericString.toString());
        }
        for (String name : List.of("backgroundA", "backgroundB", "accent")) {
            for (String value : List.of("red", "#123", "#123456; background:url(https://example.invalid)",
                    "var(--accent)", "#gggggg")) {
                ObjectNode css = request(1, AppearanceSettingsService.DEFAULTS);
                ((ObjectNode) css.get("settings")).put(name, value);
                invalid.add(css.toString());
            }
        }
        for (var bounds : java.util.Map.of("surfaceOpacity", new int[]{-1, 101}, "blur", new int[]{-1, 25},
                "radius", new int[]{11, 29}, "shadow", new int[]{-1, 101}, "schemaVersion", new int[]{0, 2}).entrySet()) {
            for (int value : bounds.getValue()) {
                ObjectNode range = request(1, AppearanceSettingsService.DEFAULTS);
                ((ObjectNode) range.get("settings")).put(bounds.getKey(), value);
                invalid.add(range.toString());
            }
        }
        ObjectNode extra = request(1, AppearanceSettingsService.DEFAULTS);
        ((ObjectNode) extra.get("settings")).put("css", "body{display:none}");
        invalid.add(extra.toString());
        ObjectNode extraRequest = request(1, AppearanceSettingsService.DEFAULTS);
        extraRequest.put("force", true);
        invalid.add(extraRequest.toString());
        for (String mode : List.of("auto", "DARK", "dark; color:red")) {
            ObjectNode node = request(1, AppearanceSettingsService.DEFAULTS);
            ((ObjectNode) node.get("settings")).put("mode", mode);
            invalid.add(node.toString());
        }
        ObjectNode boolString = request(1, AppearanceSettingsService.DEFAULTS);
        ((ObjectNode) boolString.get("settings")).put("reducedEffects", "true");
        invalid.add(boolString.toString());
        ObjectNode missingRevision = request(1, AppearanceSettingsService.DEFAULTS);
        missingRevision.remove("expectedRevision");
        invalid.add(missingRevision.toString());
        for (String revision : List.of("\"1\"", "1.0", "null", "-1", "9223372036854775807", "9223372036854775808"))
            invalid.add(request(1, AppearanceSettingsService.DEFAULTS).toString()
                    .replace("\"expectedRevision\":1", "\"expectedRevision\":" + revision));
        invalid.addAll(List.of("{}", "null", "[]", "not-json", "x".repeat(4097),
                request(1, AppearanceSettingsService.DEFAULTS) + " {}",
                request(1, AppearanceSettingsService.DEFAULTS).toString()
                        .replace("\"expectedRevision\":1", "\"expectedRevision\":1,\"expectedRevision\":1")));
        for (String payload : invalid) {
            assertThatThrownBy(() -> service.save(payload)).as(payload).isInstanceOf(IllegalArgumentException.class);
            assertThat(jdbc.queryForObject("SELECT revision FROM ui_appearance WHERE id=1", Long.class)).isEqualTo(1L);
            assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class)).isEqualTo(stored);
        }
    }

    @Test void acceptsDocumentedNumericBoundaries() {
        var minimum = new AppearanceSettingsService.Settings(1, "light", "#000000", "#ffffff", "#A1b2C3",
                0, 0, 12, 0, false);
        var maximum = new AppearanceSettingsService.Settings(1, "system", "#000000", "#ffffff", "#A1b2C3",
                100, 24, 28, 100, true);
        var savedMinimum = service.save(request(0, minimum).toString());
        assertThat(savedMinimum.settings()).isEqualTo(minimum);
        assertThat(new AppearanceSettingsService(connect()).read()).isEqualTo(savedMinimum);
        var savedMaximum = service.save(request(1, maximum).toString());
        assertThat(savedMaximum.settings()).isEqualTo(maximum);
        assertThat(new AppearanceSettingsService(connect()).read()).isEqualTo(savedMaximum);
    }

    @Test void existingOpacityValuesRemainValidWithoutRewritingSavedSettings() {
        long revision = 0;
        for (int opacity : new int[]{35, 45, 95}) {
            ObjectNode payload = request(revision, AppearanceSettingsService.DEFAULTS);
            ((ObjectNode) payload.get("settings")).put("surfaceOpacity", opacity);
            var saved = service.save(payload.toString());
            String stored = jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class);
            var reopened = new AppearanceSettingsService(connect());
            assertThat(reopened.read()).isEqualTo(saved);
            assertThat(reopened.read().settings().surfaceOpacity()).isEqualTo(opacity);
            assertThat(reopened.read().warning()).isNull();
            assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class)).isEqualTo(stored);
            assertThat(jdbc.queryForObject("SELECT revision FROM ui_appearance WHERE id=1", Long.class)).isEqualTo(++revision);
        }
    }

    @Test void legacyTenFieldsReadWithoutRewritingThenIndependentOpacitySavesWithCas() throws Exception {
        ObjectNode legacy = JSON.valueToTree(custom("dark", "#123456"));
        legacy.remove("controlOpacity");
        jdbc.update("INSERT INTO ui_appearance(id,revision,payload) VALUES(1,7,?)", legacy.toString());
        var reopened = new AppearanceSettingsService(connect());
        assertThat(reopened.read().settings().controlOpacity()).isZero();
        assertThat(reopened.read().settings().surfaceOpacity()).isEqualTo(75);
        assertThat(reopened.read().warning()).isNull();
        assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class)).isEqualTo(legacy.toString());
        assertThat(reopened.read().revision()).isEqualTo(7);
        for (int value : new int[]{0, 72, 100}) {
            var current = reopened.read();
            ObjectNode update = request(current.revision(), current.settings());
            ((ObjectNode) update.get("settings")).put("controlOpacity", value);
            var saved = reopened.save(update.toString());
            assertThat(saved.settings().controlOpacity()).isEqualTo(value);
            assertThat(saved.settings().surfaceOpacity()).isEqualTo(75);
            assertThat(saved.settings().accent()).isEqualTo("#123456");
            var stored = JSON.readTree(jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class));
            assertThat(stored.size()).isEqualTo(10);
            assertThat(stored.has("controlOpacity")).isFalse();
            assertThat(jdbc.queryForObject("SELECT control_opacity FROM ui_appearance WHERE id=1", Integer.class)).isEqualTo(value);
            assertThat(new AppearanceSettingsService(connect()).read()).isEqualTo(saved);
            assertConflict(() -> service.save(update.toString()));
            assertThat(service.read()).isEqualTo(saved);
        }
    }

    @Test void invalidStoredControlOpacityFallsBackWithoutRewritingOriginalRecord() {
        service.save(request(0, custom("dark", "#123456")).toString());
        String payload = jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class);
        for (Object value : List.of(-1, 101, 0.5, "invalid", 2147483648L)) {
            jdbc.update("UPDATE ui_appearance SET control_opacity=? WHERE id=1", value);
            var snapshot = new AppearanceSettingsService(connect()).read();
            assertThat(snapshot.settings()).isEqualTo(AppearanceSettingsService.DEFAULTS);
            assertThat(snapshot.warning()).isNotBlank();
            assertThat(snapshot.revision()).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class)).isEqualTo(payload);
            assertThat(jdbc.queryForObject("SELECT control_opacity FROM ui_appearance WHERE id=1", Object.class)).isEqualTo(value);
        }
    }

    @Test void oldSchemaMigrationPreservesBytesAndOldWriterKeepsNewSetting() throws Exception {
        jdbc.execute("DROP TABLE ui_appearance");
        jdbc.execute("CREATE TABLE ui_appearance(id INTEGER PRIMARY KEY, revision INTEGER, payload TEXT, background_data BLOB, background_content_type TEXT, background_sha256 TEXT)");
        ObjectNode legacy = JSON.valueToTree(custom("dark", "#123456")); legacy.remove("controlOpacity");
        jdbc.update("INSERT INTO ui_appearance(id,revision,payload) VALUES(1,9,?)", legacy.toString());
        for (int i = 0; i < 3; i++) {
            var migrated = new AppearanceSettingsService(connect());
            assertThat(migrated.read().settings().controlOpacity()).isZero();
            assertThat(migrated.read().revision()).isEqualTo(9);
            assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance", String.class)).isEqualTo(legacy.toString());
            assertThat(jdbc.queryForObject("SELECT control_opacity FROM ui_appearance", Integer.class)).isNull();
        }
        var saved = service.save(9, custom("dark", "#123456").withControlOpacity(72));
        // 旧版保存只更新旧列，重新升级仍保留独立设置，不改旧版改过的强调色。
        legacy.put("accent", "#654321");
        jdbc.update("UPDATE ui_appearance SET revision=revision+1,payload=? WHERE id=1 AND revision=?", legacy.toString(), saved.revision());
        var reopened = new AppearanceSettingsService(connect()).read();
        assertThat(reopened.settings().controlOpacity()).isEqualTo(72);
        assertThat(reopened.settings().accent()).isEqualTo("#654321");
        assertThat(reopened.warning()).isNull();
    }

    @Test void invalidControlOpacityCannotAlterEitherSettingOrRevision() {
        var original = service.save(0, custom("dark", "#123456"));
        for (String value : List.of("-1", "101", "0.5", "null", "true", "\"50\"", "2147483648")) {
            String input = request(original.revision(), original.settings()).toString()
                    .replace("\"controlOpacity\":0", "\"controlOpacity\":" + value);
            assertThatThrownBy(() -> service.save(input)).isInstanceOf(IllegalArgumentException.class);
            assertThat(service.read()).isEqualTo(original);
        }
    }

    @Test void casRejectsStaleInitialAndUpdatedWritesAndConcurrentWritersHaveOneWinner() throws Exception {
        var other = new AppearanceSettingsService(connect());
        var first = service.save(0, custom("light", "#112233"));
        assertConflict(() -> other.save(0, custom("dark", "#445566")));
        assertConflict(() -> other.save(9, custom("dark", "#445566")));
        assertThat(service.read()).isEqualTo(first);
        CountDownLatch ready = new CountDownLatch(2), start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var a = pool.submit(() -> competingSave(service, "#111111", ready, start));
            var b = pool.submit(() -> competingSave(other, "#222222", ready, start));
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            start.countDown();
            assertThat(List.of(a.get(10, TimeUnit.SECONDS), b.get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(true, false);
        } finally {
            start.countDown();
        }
        assertThat(service.read().revision()).isEqualTo(2);
        assertThat(service.read().settings().accent()).isIn("#111111", "#222222");
        assertConflict(() -> service.save(1, AppearanceSettingsService.DEFAULTS));
        assertThat(service.read().revision()).isEqualTo(2);
    }

    private boolean competingSave(AppearanceSettingsService target, String accent,
            CountDownLatch ready, CountDownLatch start) throws Exception {
        ready.countDown();
        if (!start.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("测试未同时启动");
        try {
            target.save(1, custom("dark", accent));
            return true;
        } catch (ResponseStatusException conflict) {
            assertThat(conflict.getStatusCode().value()).isEqualTo(409);
            return false;
        }
    }

    private void assertConflict(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ResponseStatusException.class,
                error -> assertThat(error.getStatusCode().value()).isEqualTo(409));
    }

    @Test void damagedSavedPayloadFallsBackWithoutReadOrInitializationWritingAnything() {
        service.save(0, custom("dark", "#112233"));
        for (String damaged : List.of("not-json", "{}", "null", "[]", "x".repeat(4097),
                JSON.valueToTree(AppearanceSettingsService.DEFAULTS).toString()
                        .replace("#2563eb", "url(https://example.invalid)"))) {
            jdbc.update("UPDATE ui_appearance SET revision=7,payload=? WHERE id=1", damaged);
            var reopened = new AppearanceSettingsService(connect());
            for (int i = 0; i < 2; i++) {
                var fallback = reopened.read();
                assertThat(fallback.settings()).isEqualTo(AppearanceSettingsService.DEFAULTS);
                assertThat(fallback.revision()).isEqualTo(7);
                assertThat(fallback.configured()).isTrue();
                assertThat(fallback.warning()).contains("配置无效").doesNotContain(damaged);
                assertThat(jdbc.queryForObject("SELECT payload FROM ui_appearance WHERE id=1", String.class)).isEqualTo(damaged);
                assertThat(jdbc.queryForObject("SELECT revision FROM ui_appearance WHERE id=1", Long.class)).isEqualTo(7L);
            }
        }
        assertThat(service.save(7, AppearanceSettingsService.DEFAULTS).revision()).isEqualTo(8);
        assertThat(service.read().warning()).isNull();
    }
}
