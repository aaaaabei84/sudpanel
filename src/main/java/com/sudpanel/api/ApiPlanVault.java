package com.sudpanel.api;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.concurrent.ConcurrentHashMap;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.jdbc.core.JdbcTemplate;

/** AES-GCM本机计划库。备份SQLite必须同时保存KEY_FILE_NAME；共享导出不得携带该秘密文件。 */
public final class ApiPlanVault {
    public static final String KEY_FILE_NAME = ".sudpanel-plan-v1.key";
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final ConcurrentHashMap<Object, byte[]> MEMORY_KEYS = new ConcurrentHashMap<>();
    private final JdbcTemplate jdbc;
    public ApiPlanVault(JdbcTemplate jdbc) { this.jdbc = java.util.Objects.requireNonNull(jdbc); }
    public String encrypt(String namespace, long id, String plain) { return encrypt(namespace, Long.toString(id), plain); }
    public String decrypt(String namespace, long id, String sealed) { return decrypt(namespace, Long.toString(id), sealed); }
    public String encrypt(String namespace, String id, String plain) {
        try {
            byte[] nonce = new byte[12]; RANDOM.nextBytes(nonce);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key(true), "AES"), new GCMParameterSpec(128, nonce));
            c.updateAAD(aad(namespace, id));
            return "1." + Base64.getEncoder().encodeToString(nonce) + "." + Base64.getEncoder().encodeToString(c.doFinal(plain.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        } catch (Exception e) { throw new IllegalStateException("冻结计划加密保存失败", e); }
    }
    public String decrypt(String namespace, String id, String sealed) {
        try {
            String[] p = sealed.split("\\."); if (p.length != 3 || !p[0].equals("1")) throw new IllegalArgumentException();
            byte[] nonce = Base64.getDecoder().decode(p[1]); if (nonce.length != 12) throw new IllegalArgumentException();
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key(false), "AES"), new GCMParameterSpec(128, nonce));
            c.updateAAD(aad(namespace, id));
            return new String(c.doFinal(Base64.getDecoder().decode(p[2])), java.nio.charset.StandardCharsets.UTF_8);
        } catch (Exception e) { throw new IllegalStateException("冻结计划不可读取：本机计划密钥缺失、密文损坏或版本不支持；不会自动使用当前配置", e); }
    }
    String seal(long batchId, String plain) { return encrypt("api-batch", batchId, plain); }
    String open(long batchId, String sealed) { return decrypt("api-batch", batchId, sealed); }
    /** null仅用于内存数据库；文件SQLite返回受管密钥的绝对路径，不创建文件。 */
    public Path keyFile() {
        try {
            String url;
            try (var connection = jdbc.getDataSource().getConnection()) { url = connection.getMetaData().getURL(); }
            if (url == null || !url.startsWith("jdbc:sqlite:") || url.contains(":memory:") || url.contains("mode=memory")) return null;
            String file = url.substring("jdbc:sqlite:".length());
            if (file.startsWith("file:")) file = java.net.URI.create(file).getPath();
            return Path.of(file).toAbsolutePath().normalize().getParent().resolve(KEY_FILE_NAME);
        } catch (Exception e) { throw new IllegalStateException("无法确定计划密钥保存位置", e); }
    }
    private byte[] key(boolean create) throws Exception {
        Path path = keyFile();
        synchronized (ApiPlanVault.class) {
            if (path == null) {
                Object source = jdbc.getDataSource();
                if (!create && !MEMORY_KEYS.containsKey(source)) throw new IllegalStateException("计划密钥不存在");
                return MEMORY_KEYS.computeIfAbsent(source, ignored -> randomKey());
            }
            if (Files.isSymbolicLink(path)) throw new IllegalStateException("计划密钥不能是符号链接");
            if (!Files.exists(path)) {
                if (!create) throw new IllegalStateException("本机计划密钥不存在");
                if (hasEncryptedAssets()) throw new IllegalStateException("数据库已有加密资产但配对密钥丢失，不能初始化新密钥");
                // 丢失原密钥时，新建密钥会把同库历史分成两套不可兼容密文。
                // 只有尚无加密资产的数据库允许初始化；恢复必须使用配对备份。
                byte[] value = randomKey();
                try { Files.createFile(path, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))); }
                catch (UnsupportedOperationException e) { Files.createFile(path); }
                Files.write(path, value, StandardOpenOption.WRITE);
            }
            byte[] value = Files.readAllBytes(path); if (value.length != 32) throw new IllegalStateException("计划密钥格式无效"); return value;
        }
    }
    /** 密钥为同库配对资产，检查所有模块，绕过目录SQL命名空间。 */
    private boolean hasEncryptedAssets() throws java.sql.SQLException {
        try (var connection = jdbc.getDataSource().getConnection()) {
            var raw = connection.getMetaData().getConnection();
            var tables = new java.util.HashSet<String>();
            try (var statement = raw.createStatement(); var rows = statement.executeQuery("SELECT name FROM sqlite_master WHERE type='table'")) {
                while (rows.next()) tables.add(rows.getString(1));
            }
            for (String prefix : java.util.List.of("", "perf_", "visibility_")) {
                for (String name : java.util.List.of("api_batch_plan", "api_workspace", "api_secret_reference", "api_http_profile")) {
                    String table = prefix + name;
                    if (tables.contains(table) && exists(raw, table, "1=1")) return true;
                }
                String executions = prefix + "api_exec";
                if (tables.contains(executions)) {
                    boolean metadata = false;
                    try (var statement = raw.createStatement(); var rows = statement.executeQuery("PRAGMA table_info(" + executions + ")")) {
                        while (rows.next()) if ("metadata".equals(rows.getString("name"))) metadata = true;
                    }
                    if (metadata && exists(raw, executions, "CASE WHEN json_valid(metadata) THEN json_type(metadata,'$.secretMask')='object' ELSE 0 END")) return true;
                }
            }
            for (String table : java.util.List.of("perf_run_plan", "perf_run_conditions"))
                if (tables.contains(table) && exists(raw, table, "1=1")) return true;
            for (String table : java.util.List.of("api_baseline", "perf_api_baseline", "visibility_api_baseline", "perf_step_exec"))
                if (tables.contains(table) && exists(raw, table, "CASE WHEN json_valid(exec_json) THEN CASE WHEN json_valid(json_extract(exec_json,'$.metadata')) THEN json_type(json_extract(exec_json,'$.metadata'),'$.secretMask')='object' ELSE 0 END ELSE 0 END")) return true;
            return false;
        }
    }
    private static boolean exists(java.sql.Connection connection, String table, String condition) throws java.sql.SQLException {
        try (var statement = connection.createStatement();
             var result = statement.executeQuery("SELECT EXISTS(SELECT 1 FROM " + table + " WHERE " + condition + " LIMIT 1)")) {
            return result.next() && result.getBoolean(1);
        }
    }
    private static byte[] aad(String namespace, String id) {
        if (namespace == null || !namespace.matches("[a-z][a-z0-9-]{0,40}") || id == null || !id.matches("[A-Za-z0-9_.-]{1,100}")) throw new IllegalArgumentException("计划身份无效");
        return ("sudpanel-plan-v1:" + namespace + ":" + id).getBytes(java.nio.charset.StandardCharsets.UTF_8);
    }
    private static byte[] randomKey() { byte[] b = new byte[32]; RANDOM.nextBytes(b); return b; }
}
