package com.sudpanel.config;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.ByteArrayInputStream;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

/** 全局外观仅保存受限的结构化参数；读取不会修复或覆盖已有配置。 */
@Service
public class AppearanceSettingsService {
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
    private static final Set<String> SETTINGS_FIELDS = Set.of("schemaVersion", "mode", "backgroundA",
            "backgroundB", "accent", "surfaceOpacity", "blur", "radius", "shadow", "reducedEffects");
    private static final Set<String> CURRENT_SETTINGS_FIELDS = java.util.stream.Stream.concat(SETTINGS_FIELDS.stream(), java.util.stream.Stream.of("controlOpacity")).collect(java.util.stream.Collectors.toUnmodifiableSet());
    private static final Set<String> REQUEST_FIELDS = Set.of("expectedRevision", "settings");
    private static final int MAX_PAYLOAD_LENGTH = 4096;
    public static final int BACKGROUND_LIMIT = 5 * 1024 * 1024;
    private static final int MAX_DATA_URL_LENGTH = ((BACKGROUND_LIMIT + 2) / 3) * 4 + 32;
    private static final int MAX_REQUEST_LENGTH = MAX_DATA_URL_LENGTH + MAX_PAYLOAD_LENGTH;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;

    public record Settings(int schemaVersion, String mode, String backgroundA, String backgroundB, String accent,
            int surfaceOpacity, int blur, int radius, int shadow, boolean reducedEffects, int controlOpacity) {
        public Settings(int schemaVersion, String mode, String backgroundA, String backgroundB, String accent,
                int surfaceOpacity, int blur, int radius, int shadow, boolean reducedEffects) {
            this(schemaVersion, mode, backgroundA, backgroundB, accent, surfaceOpacity, blur, radius, shadow, reducedEffects, 0);
        }
        Settings withControlOpacity(int value) {
            return new Settings(schemaVersion, mode, backgroundA, backgroundB, accent, surfaceOpacity,
                    blur, radius, shadow, reducedEffects, value);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Snapshot(long revision, boolean configured, Settings settings, String warning,
            @JsonInclude(JsonInclude.Include.ALWAYS) Background background) {
        public Snapshot(long revision, boolean configured, Settings settings, String warning) {
            this(revision, configured, settings, warning, null);
        }
    }
    public record Background(String sha256, String contentType) {}
    public record BackgroundImage(byte[] data, String contentType, String sha256) {}
    private record BackgroundChange(String action, BackgroundImage image) {}

    public static final Settings DEFAULTS = new Settings(1, "system", "#93c5fd", "#f9a8d4", "#2563eb",
            45, 20, 24, 45, false);

    public AppearanceSettingsService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
        // 不插入默认行；旧库初次启动及重复初始化都保持“尚未配置”。
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS ui_appearance (
                  id INTEGER PRIMARY KEY CHECK(id=1),
                  revision INTEGER NOT NULL CHECK(revision>=1),
                  payload TEXT NOT NULL,
                  background_data BLOB,
                  background_content_type TEXT,
                  background_sha256 TEXT,
                  control_opacity INTEGER
                )
                """);
        // 旧外观表只增加可空列，保留原设置、版本和“没有自定义背景”的含义。
        for (String definition : List.of("background_data BLOB", "background_content_type TEXT", "background_sha256 TEXT", "control_opacity INTEGER")) {
            String name = definition.substring(0, definition.indexOf(' '));
            if (jdbc.queryForList("PRAGMA table_info(ui_appearance)").stream()
                    .noneMatch(column -> name.equals(column.get("name"))))
                jdbc.execute("ALTER TABLE ui_appearance ADD COLUMN " + definition);
        }
    }

    public Snapshot read() {
        var rows = jdbc.query("SELECT revision,payload,background_data,background_content_type,background_sha256,control_opacity FROM ui_appearance WHERE id=1", (row, index) -> {
            long revision = row.getLong(1);
            Settings settings = DEFAULTS;
            String warning = null;
            try {
                settings = decodeSettings(parse(row.getString(2)));
                Object opacity = row.getObject(6);
                if (opacity != null) {
                    if (!(opacity instanceof Integer value) || value < 0 || value > 100)
                        throw bad("交互控件不透明度记录无效");
                    settings = settings.withControlOpacity(value);
                }
            } catch (IllegalArgumentException invalid) {
                // 保留原版本，用户可显式保存修复；GET 不落写，也不暴露坏内容。
                settings = DEFAULTS;
                warning = "已保存的外观配置无效，当前使用默认外观；请重新保存设置";
            }
            Background background = null;
            try {
                background = storedBackground(row.getBytes(3), row.getString(4), row.getString(5));
            } catch (IllegalArgumentException invalid) {
                warning = (warning == null ? "" : warning + "；") + "已保存的背景图片无效，当前不显示背景；请重新选择或移除";
            }
            return new Snapshot(revision, true, settings, warning, background);
        });
        return rows.isEmpty() ? new Snapshot(0, false, DEFAULTS, null) : rows.getFirst();
    }

    /** 严格读取原始 JSON，拒绝重复字段、缺失字段、类型转换及任意额外 CSS 字段。 */
    public Snapshot save(String payload) {
        JsonNode root = parse(payload, MAX_REQUEST_LENGTH);
        if (root != null && root.isObject() && root.has("background"))
            requireFields(root, Set.of("expectedRevision", "settings", "background"), "外观设置请求");
        else requireFields(root, REQUEST_FIELDS, "外观设置请求");
        JsonNode revision = root.get("expectedRevision");
        if (!revision.isIntegralNumber() || !revision.canConvertToLong())
            throw bad("外观设置版本必须是非负整数");
        return save(revision.longValue(), decodeSettings(root.get("settings")), decodeBackground(root.get("background")));
    }

    public Snapshot save(long expectedRevision, Settings settings) {
        return save(expectedRevision, settings, new BackgroundChange("KEEP", null));
    }

    private Snapshot save(long expectedRevision, Settings settings, BackgroundChange background) {
        if (expectedRevision < 0 || expectedRevision == Long.MAX_VALUE) throw bad("外观设置版本无效");
        validate(settings);
        String payload;
        try {
            // 旧版严格接受十字段；新设置独立加列，回滚App仍能读取原有外观与背景。
            ObjectNode legacy = JSON.valueToTree(settings);
            legacy.remove("controlOpacity");
            payload = JSON.writeValueAsString(legacy);
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("外观设置序列化失败", failure);
        }
        // 设置与图片由同一条条件 SQL 修改，事务内读取回执，失败或版本冲突都保留整行。
        return tx.execute(status -> {
            BackgroundImage image = background.image();
            int changed;
            if (expectedRevision == 0) {
                changed = jdbc.update("INSERT OR IGNORE INTO ui_appearance(id,revision,payload,background_data,background_content_type,background_sha256,control_opacity) VALUES(1,1,?,?,?,?,?)",
                        payload, image == null ? null : image.data(), image == null ? null : image.contentType(), image == null ? null : image.sha256(), settings.controlOpacity());
            } else if (background.action().equals("KEEP")) {
                changed = jdbc.update("UPDATE ui_appearance SET revision=revision+1,payload=?,control_opacity=? WHERE id=1 AND revision=?", payload, settings.controlOpacity(), expectedRevision);
            } else {
                changed = jdbc.update("UPDATE ui_appearance SET revision=revision+1,payload=?,background_data=?,background_content_type=?,background_sha256=?,control_opacity=? WHERE id=1 AND revision=?",
                        payload, image == null ? null : image.data(), image == null ? null : image.contentType(), image == null ? null : image.sha256(), settings.controlOpacity(), expectedRevision);
            }
            if (changed != 1)
                throw new ResponseStatusException(HttpStatus.CONFLICT, "外观设置已被其他窗口更新，请重新读取后再保存");
            return read();
        });
    }

    private static JsonNode parse(String payload) {
        return parse(payload, MAX_PAYLOAD_LENGTH);
    }

    private static JsonNode parse(String payload, int limit) {
        if (payload == null || payload.isBlank() || payload.length() > limit)
            throw bad("外观设置内容为空或超过长度限制");
        try {
            return JSON.readTree(payload);
        } catch (JsonProcessingException invalid) {
            throw bad("外观设置不是合法 JSON，字段不能重复");
        }
    }

    public BackgroundImage background(String expectedSha256) {
        if (expectedSha256 == null || !expectedSha256.matches("[0-9a-f]{64}")) throw bad("背景图片指纹无效");
        var rows = jdbc.query("SELECT background_data,background_content_type,background_sha256 FROM ui_appearance WHERE id=1",
                (row, index) -> new BackgroundImage(row.getBytes(1), row.getString(2), row.getString(3)));
        if (rows.isEmpty()) throw missingBackground();
        BackgroundImage image = rows.getFirst();
        try {
            Background metadata = storedBackground(image.data(), image.contentType(), image.sha256());
            if (metadata == null || !expectedSha256.equals(metadata.sha256())) throw missingBackground();
            validateImage(image.data(), image.contentType());
            return image;
        } catch (IllegalArgumentException invalid) {
            throw missingBackground();
        }
    }

    private static ResponseStatusException missingBackground() {
        return new ResponseStatusException(HttpStatus.NOT_FOUND, "背景图片不存在或已更新，请重新读取外观设置");
    }

    private static BackgroundChange decodeBackground(JsonNode node) {
        if (node == null || node.isNull()) return new BackgroundChange("KEEP", null);
        if (!node.isObject() || !node.path("action").isTextual()) throw bad("背景图片操作无效");
        String action = node.get("action").textValue();
        if (action.equals("REMOVE")) {
            requireFields(node, Set.of("action"), "移除背景请求");
            return new BackgroundChange(action, null);
        }
        if (!action.equals("REPLACE")) throw bad("背景图片操作必须为 REPLACE 或 REMOVE");
        requireFields(node, Set.of("action", "dataUrl"), "替换背景请求");
        String url = text(node, "dataUrl");
        if (url.length() > MAX_DATA_URL_LENGTH) throw bad("背景图片不能超过 5MiB");
        String type;
        if (url.startsWith("data:image/png;base64,")) type = "image/png";
        else if (url.startsWith("data:image/jpeg;base64,")) type = "image/jpeg";
        else throw bad("背景图片仅支持 PNG 或 JPEG，不支持 SVG、WebP 或外部链接");
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(url.substring(url.indexOf(',') + 1));
        } catch (IllegalArgumentException invalid) {
            throw bad("背景图片的 Base64 内容无效");
        }
        validateImage(bytes, type);
        return new BackgroundChange(action, new BackgroundImage(bytes, type, sha256(bytes)));
    }

    private static Background storedBackground(byte[] data, String contentType, String sha256) {
        if (data == null && contentType == null && sha256 == null) return null;
        if (data == null || data.length == 0 || data.length > BACKGROUND_LIMIT
                || !Set.of("image/png", "image/jpeg").contains(contentType == null ? "" : contentType)
                || sha256 == null || !sha256.matches("[0-9a-f]{64}") || !sha256(data).equals(sha256))
            throw bad("背景图片记录损坏");
        return new Background(sha256, contentType);
    }

    private static void validateImage(byte[] data, String contentType) {
        if (data.length == 0 || data.length > BACKGROUND_LIMIT) throw bad("背景图片为空或超过 5MiB");
        // 解码器可能容忍截断尾部；额外核对标准结束标记，不能把半张图片视为保存成功。
        byte[] pngEnd = { 0, 0, 0, 0, 73, 69, 78, 68, (byte) 174, 66, 96, (byte) 130 };
        if (contentType.equals("image/png") && (data.length < pngEnd.length
                || !java.util.Arrays.equals(java.util.Arrays.copyOfRange(data, data.length - pngEnd.length, data.length), pngEnd)))
            throw bad("PNG 背景图片内容不完整或结束标记无效");
        if (contentType.equals("image/jpeg") && (data.length < 4
                || data[data.length - 2] != (byte) 255 || data[data.length - 1] != (byte) 217))
            throw bad("JPEG 背景图片内容不完整或结束标记无效");
        try (var input = new MemoryCacheImageInputStream(new ByteArrayInputStream(data))) {
            var readers = ImageIO.getImageReaders(input);
            if (!readers.hasNext()) throw bad("背景图片不是可识别的 PNG 或 JPEG 文件");
            var reader = readers.next();
            try {
                String format = reader.getFormatName().toLowerCase(Locale.ROOT);
                if (!(contentType.equals("image/png") && format.equals("png")
                        || contentType.equals("image/jpeg") && Set.of("jpeg", "jpg").contains(format)))
                    throw bad("背景图片的真实格式与声明类型不一致");
                reader.setInput(input, true, true);
                int width = reader.getWidth(0), height = reader.getHeight(0);
                if (width < 1 || height < 1 || width > 8192 || height > 8192 || (long) width * height > 24_000_000L)
                    throw bad("背景图片宽高不能超过 8192，且总像素不能超过 2400 万");
                boolean[] warned = { false };
                reader.addIIOReadWarningListener((source, warning) -> warned[0] = true);
                var decoded = reader.read(0);
                if (decoded == null || warned[0]) throw bad("背景图片内容不完整或已损坏");
                decoded.flush();
            } finally {
                reader.dispose();
            }
        } catch (IllegalArgumentException invalid) {
            throw invalid;
        } catch (Exception invalid) {
            throw bad("背景图片内容无法解码或已损坏");
        }
    }

    private static String sha256(byte[] data) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
        } catch (java.security.NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("背景图片指纹算法不可用", impossible);
        }
    }

    private static Settings decodeSettings(JsonNode root) {
        // 旧十字段配置只在读取结果补默认值，不改原payload或revision；显式保存才落新字段。
        requireFields(root, root != null && root.has("controlOpacity") ? CURRENT_SETTINGS_FIELDS : SETTINGS_FIELDS, "外观设置");
        Settings settings = new Settings(integer(root, "schemaVersion"), text(root, "mode"),
                text(root, "backgroundA"), text(root, "backgroundB"), text(root, "accent"),
                integer(root, "surfaceOpacity"), integer(root, "blur"), integer(root, "radius"),
                integer(root, "shadow"), bool(root, "reducedEffects"), root.has("controlOpacity") ? integer(root, "controlOpacity") : 0);
        validate(settings);
        return settings;
    }

    private static void requireFields(JsonNode root, Set<String> fields, String label) {
        if (root == null || !root.isObject() || root.size() != fields.size())
            throw bad(label + "字段不完整或包含不支持的字段");
        for (String name : fields) if (!root.has(name)) throw bad(label + "缺少字段：" + name);
    }

    private static int integer(JsonNode root, String name) {
        JsonNode value = root.get(name);
        if (!value.isIntegralNumber() || !value.canConvertToInt()) throw bad(name + "必须是整数");
        return value.intValue();
    }

    private static String text(JsonNode root, String name) {
        JsonNode value = root.get(name);
        if (!value.isTextual()) throw bad(name + "必须是字符串");
        return value.textValue();
    }

    private static boolean bool(JsonNode root, String name) {
        JsonNode value = root.get(name);
        if (!value.isBoolean()) throw bad(name + "必须是布尔值");
        return value.booleanValue();
    }

    private static void validate(Settings settings) {
        if (settings == null) throw bad("外观设置不能为空");
        if (settings.schemaVersion() != 1) throw bad("外观设置格式版本必须为 1");
        if (settings.mode() == null || !Set.of("light", "dark", "system").contains(settings.mode()))
            throw bad("外观模式必须为 light、dark 或 system");
        color(settings.backgroundA(), "背景颜色 A");
        color(settings.backgroundB(), "背景颜色 B");
        color(settings.accent(), "强调色");
        range(settings.surfaceOpacity(), 0, 100, "表面不透明度");
        range(settings.controlOpacity(), 0, 100, "交互控件不透明度");
        range(settings.blur(), 0, 24, "模糊强度");
        range(settings.radius(), 12, 28, "圆角");
        range(settings.shadow(), 0, 100, "阴影强度");
    }

    private static void color(String value, String name) {
        if (value == null || !value.matches("#[0-9a-fA-F]{6}")) throw bad(name + "必须为 #RRGGBB 颜色");
    }

    private static void range(int value, int min, int max, String name) {
        if (value < min || value > max) throw bad(name + "必须在 " + min + "～" + max + " 之间");
    }

    private static IllegalArgumentException bad(String message) {
        return new IllegalArgumentException(message);
    }
}
