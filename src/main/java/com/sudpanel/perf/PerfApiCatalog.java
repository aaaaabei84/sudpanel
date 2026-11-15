package com.sudpanel.perf;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.api.*;
import com.sudpanel.config.AppProperties;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/** 性能目录的首次复制与默认组整理，共用管理逻辑由模块目录内核提供。 */
@Service
public class PerfApiCatalog extends ModuleApiCatalog {
    public static final String GROUP_KEY = "perf_interface_group";
    public static final String ENV_KEY = "perf_interface_env";
    private static final String MIGRATION_KEY = "perf_interface_migrated_v1";
    private static final String DEFAULT_GROUP_KEY = "perf_interface_default_group_v2";
    private static final List<String> ROLE_KEYS = List.of(PerfRepository.SETTING_AI_CASE_BATCH,
            PerfRepository.SETTING_AI_CASE_START, PerfRepository.SETTING_AI_CASE_END, PerfRepository.SETTING_AI_CASE_CLEAR);
    private static final List<String> ROLE_NAMES = List.of("批量加入", "游戏开始", "游戏结束", "房间清理");
    public PerfApiCatalog(JdbcTemplate db, PerfRepository perf, ApiRepository source,
                          ApiFileStore sourceFiles, ApiHttpProfiles sourceProfiles, AppProperties props,
                          @Value("${sudpanel.api.proxy:}") String proxy) {
        super(db,perf,props,proxy,"perf","性能测试",ROLE_KEYS,ROLE_NAMES,Set.of(0,1,2,3));
        db.execute("CREATE TABLE IF NOT EXISTS perf_interface_catalog_archive(id TEXT PRIMARY KEY,snapshot_json TEXT NOT NULL,archived_at TEXT NOT NULL)");
        migrate(source);
        normalizeDefaultGroup();
    }
    private void copyTable(String table, String where, Object... args) {
        // Names come only from the fixed migration table list below; values are always SQL parameters.
        var columns = db.queryForList("PRAGMA table_info(" + table + ")").stream().map(row -> row.get("name").toString()).toList();
        String joined = String.join(",", columns.stream().map(c -> "\"" + c + "\"").toList());
        db.update("INSERT INTO perf_" + table + "(" + joined + ") SELECT " + joined + " FROM " + table + where, args);
    }
    private void migrate(ApiRepository source) {
        tx.executeWithoutResult(status -> {
            if ("1".equals(perf.getSetting(MIGRATION_KEY))) return;
            List<ApiSpec> originals = source.listCases();
            var chosen = new ArrayList<Long>();
            for (int i = 0; i < ROLE_KEYS.size(); i++) {
                Long explicit = id(perf.getSetting(ROLE_KEYS.get(i)));
                chosen.add(explicit == null ? unique(originals, ROLE_NAMES.get(i)) : explicit);
            }
            var copied = new LinkedHashSet<Long>(); chosen.stream().filter(Objects::nonNull).forEach(copied::add);
            copied.addAll(db.queryForList("SELECT DISTINCT json_extract(summary_json,'$.queryCaseId') FROM perf_settlement_check "
                    + "WHERE json_valid(summary_json) AND json_type(summary_json,'$.queryCaseId')='integer'", Long.class));
            copied.removeIf(caseId -> originals.stream().noneMatch(c -> Objects.equals(c.id(), caseId)));
            for (String table : List.of("api_env", "api_sign", "api_var", "api_secret_reference", "api_http_profile", "api_code")) {
                db.update("DELETE FROM perf_" + table); copyTable(table, "");
            }
            db.update("DELETE FROM perf_api_case_group");
            db.update("DELETE FROM perf_api_case");
            if (!copied.isEmpty()) {
                String marks = String.join(",", Collections.nCopies(copied.size(), "?"));
                copyTable("api_case", " WHERE id IN (" + marks + ")", copied.toArray());
                var ids = Pattern.compile("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}");
                var dependencies = new HashSet<String>(); var json = new ObjectMapper();
                for (ApiSpec spec : originals) if (copied.contains(spec.id())) {
                    try { var match = ids.matcher(json.writeValueAsString(spec)); while (match.find()) dependencies.add(match.group()); }
                    catch (java.io.IOException failure) { throw new IllegalArgumentException("接口副本无法序列化", failure); }
                }
                for (String file : dependencies) copyTable("api_file", " WHERE id=?", file);
            }
            Long group = repository.createCaseGroup("默认流程", null).id();
            db.update("UPDATE perf_api_case SET group_id=?", group);
            Long env = chosen.getFirst() != null && copied.contains(chosen.getFirst())
                    ? source.resolveEnvForCase(chosen.getFirst()) : repository.defaultEnvId();
            db.update("INSERT INTO perf_interface_env_group(name) VALUES(?)", "迁入环境");
            long envGroup = db.queryForObject("SELECT id FROM perf_interface_env_group WHERE name=?", Long.class, "迁入环境");
            db.update("INSERT INTO perf_interface_env_membership(env_id,group_id) SELECT id,? FROM perf_api_env", envGroup);
            perf.putSetting(GROUP_KEY, group.toString()); perf.putSetting(ENV_KEY, env.toString());
            for (int i = 0; i < chosen.size(); i++) {
                if (chosen.get(i) != null && !copied.contains(chosen.get(i))) chosen.set(i, null);
                if (perf.getSetting(ROLE_KEYS.get(i)) == null || perf.getSetting(ROLE_KEYS.get(i)).isBlank())
                    perf.putSetting(ROLE_KEYS.get(i), Objects.toString(chosen.get(i), ""));
            }
            db.update("INSERT INTO perf_interface_group_binding(group_id,case_batch,case_start,case_end,case_clear) VALUES(?,?,?,?,?)",
                    group, chosen.get(0), chosen.get(1), chosen.get(2), chosen.get(3));
            perf.putSetting(MIGRATION_KEY, "1");
            perf.putSetting(DEFAULT_GROUP_KEY, "1");
        });
    }
    private void normalizeDefaultGroup() {
        tx.executeWithoutResult(status -> {
            if ("1".equals(perf.getSetting(DEFAULT_GROUP_KEY))) return;
            var groups = repository.listCaseGroups();
            Selection current = selection();
            var cases = db.queryForList("SELECT * FROM perf_api_case ORDER BY id");
            var snapshot = new LinkedHashMap<String,Object>();
            snapshot.put("schema", 1); snapshot.put("selection", current);
            snapshot.put("cases", cases);
            snapshot.put("groups", db.queryForList("SELECT * FROM perf_api_case_group ORDER BY id"));
            snapshot.put("bindings", db.queryForList("SELECT * FROM perf_interface_group_binding ORDER BY group_id"));
            snapshot.put("preferences", db.queryForList("SELECT * FROM perf_api_case_group_preference"));
            try {
                db.update("INSERT INTO perf_interface_catalog_archive(id,snapshot_json,archived_at) VALUES(?,?,?)",
                        DEFAULT_GROUP_KEY, new ObjectMapper().writeValueAsString(snapshot), java.time.Instant.now().toString());
            } catch (java.io.IOException invalid) { throw new IllegalStateException("无法保存原接口目录，未整理默认组", invalid); }
            Set<Long> keep = new LinkedHashSet<>();
            current.ids().stream().filter(Objects::nonNull).forEach(keep::add);
            keep.addAll(db.queryForList("SELECT DISTINCT json_extract(summary_json,'$.queryCaseId') FROM perf_settlement_check "
                    + "WHERE json_valid(summary_json) AND json_type(summary_json,'$.queryCaseId')='integer'", Long.class));
            List<String> stamps = db.queryForList("SELECT updated_at FROM perf_setting WHERE key=?", String.class, MIGRATION_KEY);
            String migratedAt = stamps.isEmpty() ? null : stamps.getFirst();
            for (var row : cases) {
                long caseId = ((Number) row.get("id")).longValue();
                if (changedAfter(row.get("created_at"), migratedAt) || changedAfter(row.get("updated_at"), migratedAt)) keep.add(caseId);
            }
            Long group = groups.stream().filter(g -> Objects.equals(g.id(), current.groupId())).map(ApiCaseGroup::id).findFirst().orElse(null);
            if (group == null && !groups.isEmpty()) group = groups.getFirst().id();
            if (group == null) group = repository.createCaseGroup("默认流程", null).id();
            for (var row : cases) {
                long caseId = ((Number) row.get("id")).longValue();
                if (keep.contains(caseId)) db.update("UPDATE perf_api_case SET group_id=? WHERE id=?", group, caseId);
                else db.update("DELETE FROM perf_api_case WHERE id=?", caseId);
            }
            db.update("DELETE FROM perf_interface_group_binding");
            db.update("DELETE FROM perf_api_case_group WHERE id<>?", group);
            db.update("UPDATE perf_api_case_group SET name=?,env_id=NULL,import_note=NULL,import_path=NULL WHERE id=?", "默认流程", group);
            db.update("UPDATE perf_api_case_group_preference SET ungrouped_env_id=NULL");
            Set<Long> existing = new HashSet<>();
            for (var row : cases) existing.add(((Number) row.get("id")).longValue());
            var roles = new ArrayList<Long>();
            for (Long caseId : current.ids()) roles.add(caseId != null && existing.contains(caseId) ? caseId : null);
            writeBinding(new Selection(group, current.envId(), roles.get(0), roles.get(1), roles.get(2), roles.get(3)));
            perf.putSetting(GROUP_KEY, group.toString());
            for (int i = 0; i < ROLE_KEYS.size(); i++) perf.putSetting(ROLE_KEYS.get(i), Objects.toString(roles.get(i), ""));
            perf.putSetting(DEFAULT_GROUP_KEY, "1");
        });
    }
    private static boolean changedAfter(Object timestamp, String baseline) {
        if (baseline == null) return true;
        if (timestamp == null || timestamp.toString().isBlank()) return false;
        try { return java.time.Instant.parse(timestamp.toString()).isAfter(java.time.Instant.parse(baseline)); }
        catch (java.time.format.DateTimeParseException unknown) { return true; }
    }

}
