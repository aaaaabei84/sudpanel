package com.sudpanel.api;

import com.sudpanel.config.AppProperties;
import com.sudpanel.perf.PerfRepository;
import java.nio.file.Path;
import java.nio.file.Files;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** 共用目录管理规则；各模块独立表、设置键和执行器。 */
public abstract class ModuleApiCatalog {
    protected final JdbcTemplate db;
    protected final PerfRepository perf;
    protected final ApiRepository repository;
    protected final TransactionTemplate tx;
    private final ApiRunner executor;
    private final String scope, label, groupKey, environmentKey;
    private final List<String> roleKeys, roleNames;
    private final Set<Integer> requiredRoles, allowedRoles;

    private static final List<String> ROLE_COLUMNS = List.of("case_batch","case_start","case_end","case_clear",
            "case_runaway","case_leave","case_ready","case_cancel_ready");
    private final List<String> bindingColumns;

    public record Binding(Long caseBatch, Long caseStart, Long caseEnd, Long caseClear, Long caseRunaway,
                          Long caseLeave, Long caseReady, Long caseCancelReady) {
        public Binding(Long batch, Long start, Long end, Long clear) { this(batch,start,end,clear,null); }
        public Binding(Long batch, Long start, Long end, Long clear, Long runaway) {
            this(batch,start,end,clear,runaway,null,null,null);
        }
        List<Long> ids() { return Arrays.asList(caseBatch,caseStart,caseEnd,caseClear,caseRunaway,caseLeave,caseReady,caseCancelReady); }
    }
    public record Selection(Long groupId, Long envId, Long caseBatch, Long caseStart, Long caseEnd, Long caseClear,
                            Long caseRunaway, Long caseLeave, Long caseReady, Long caseCancelReady) {
        public Selection(Long group,Long env,Long batch,Long start,Long end,Long clear) {
            this(group,env,batch,start,end,clear,null);
        }
        public Selection(Long group,Long env,Long batch,Long start,Long end,Long clear,Long runaway) {
            this(group,env,batch,start,end,clear,runaway,null,null,null);
        }
        private Selection(Long group,Long env,Binding b) {
            this(group,env,b.caseBatch(),b.caseStart(),b.caseEnd(),b.caseClear(),b.caseRunaway(),b.caseLeave(),b.caseReady(),b.caseCancelReady());
        }
        Binding binding() { return new Binding(caseBatch,caseStart,caseEnd,caseClear,caseRunaway,caseLeave,caseReady,caseCancelReady); }
        public List<Long> ids() { return binding().ids(); }
    }
    private static Binding fromIds(List<Long> ids) {
        Long[] v=Arrays.copyOf(ids.toArray(Long[]::new),ROLE_COLUMNS.size());
        return new Binding(v[0],v[1],v[2],v[3],v[4],v[5],v[6],v[7]);
    }
    public record GroupInput(String name, Long envId) {}
    public record EnvInput(String name, Long groupId, Boolean strictVariables,
                           ApiVariables.VarSet variables, ApiSigner.Config sign) {}

    protected ModuleApiCatalog(JdbcTemplate db, PerfRepository settings, AppProperties props, String proxy,
                               String scope, String label, List<String> roleKeys, List<String> roleNames,
                               Set<Integer> requiredRoles) {
        this(db,settings,props,proxy,scope,label,roleKeys,roleNames,requiredRoles,Set.of());
    }
    protected ModuleApiCatalog(JdbcTemplate db,PerfRepository settings,AppProperties props,String proxy,
                               String scope,String label,List<String> roleKeys,List<String> roleNames,
                               Set<Integer> requiredRoles,Set<Integer> optionalRoles) {
        if (!Set.of("perf", "visibility").contains(scope) || (scope.equals("perf") ? roleKeys.size()!=4 : roleKeys.size()!=8) || roleNames.size()!=roleKeys.size())
            throw new IllegalArgumentException("接口目录作用域无效");
        this.db=db; this.perf=settings; this.scope=scope; this.label=label;
        this.groupKey=scope+"_interface_group"; this.environmentKey=scope+"_interface_env";
        this.bindingColumns=ROLE_COLUMNS.subList(0,Math.max(5,roleKeys.size()));
        this.roleKeys=List.copyOf(roleKeys); this.roleNames=List.copyOf(roleNames); this.requiredRoles=Set.copyOf(requiredRoles);
        var allowed=new HashSet<>(requiredRoles);allowed.addAll(optionalRoles);this.allowedRoles=Set.copyOf(allowed);
        tx=new TransactionTemplate(new DataSourceTransactionManager(Objects.requireNonNull(db.getDataSource())));
        requireExistingKey();
        var ownDb=new JdbcTemplate(new ModuleApiDataSource(db.getDataSource(),scope));
        repository=new ApiRepository(ownDb,db.getDataSource());
        var files=new ApiFileStore(ownDb,Path.of(props.dbPath()).resolveSibling(scope+"-interface.db"));
        var profiles=new ApiHttpProfiles(ownDb,repository);
        executor=new ApiRunner(repository,new CodeDictionary(repository),proxy);
        executor.fileStore(files); executor.setAdvancedProfiles(profiles);
        db.execute("CREATE TABLE IF NOT EXISTS "+scope+"_interface_env_group(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE)");
        db.execute("CREATE TABLE IF NOT EXISTS "+scope+"_interface_env_membership(env_id INTEGER PRIMARY KEY,group_id INTEGER)");
        db.execute("CREATE TABLE IF NOT EXISTS "+scope+"_interface_group_binding(group_id INTEGER PRIMARY KEY,case_batch INTEGER,case_start INTEGER,case_end INTEGER,case_clear INTEGER)");
        var existingColumns=db.queryForList("PRAGMA table_info("+scope+"_interface_group_binding)").stream().map(row->row.get("name")).toList();
        for(String column:bindingColumns) if(!existingColumns.contains(column))
            db.execute("ALTER TABLE "+scope+"_interface_group_binding ADD COLUMN "+column+" INTEGER");
    }
    private void requireExistingKey() {
        Path key = new ApiPlanVault(db).keyFile();
        if (key == null) return;
        boolean encrypted = false;
        for (String table : List.of("api_batch_plan","api_workspace","api_secret_reference","api_http_profile","perf_run_plan","perf_run_conditions","perf_api_secret_reference","perf_api_http_profile","visibility_api_secret_reference","visibility_api_http_profile")) {
            if (!db.queryForList("SELECT name FROM sqlite_master WHERE type='table' AND name=?", String.class, table).isEmpty()
                    && Boolean.TRUE.equals(db.queryForObject("SELECT EXISTS(SELECT 1 FROM " + table + " LIMIT 1)", Boolean.class))) encrypted = true;
        }
        if (!Files.exists(key) && !encrypted) return;
        try {
            if (Files.isSymbolicLink(key) || !Files.isRegularFile(key) || Files.readAllBytes(key).length != 32)
                throw new IllegalStateException("现有数据库配对密钥不可用，请先恢复配对密钥");
        } catch (java.io.IOException | IllegalArgumentException invalid) {
            throw new IllegalStateException("现有数据库配对密钥不可用，请先恢复配对密钥", invalid);
        }
    }
    public ApiRepository repo() { return repository; }
    public ApiRunner runner() { return executor; }
    protected static Long id(String text) {
        if (text == null || text.isBlank()) return null;
        try { long n = Long.parseLong(text); return n > 0 ? n : null; }
        catch (NumberFormatException ignored) { return null; }
    }
    public synchronized Long selectedGroupId() { return id(perf.getSetting(groupKey)); }
    public synchronized Long selectedEnvironmentId() { return id(perf.getSetting(environmentKey)); }
    public synchronized Selection selection() {
        Binding bound=fromIds(roleKeys.stream().map(key->id(perf.getSetting(key))).toList());
        return new Selection(selectedGroupId(),selectedEnvironmentId(),bound);
    }
    public synchronized void validateSelection() { validate(selection(), true); }
    private void validate(Selection input, boolean complete) {
        if (input == null || complete && (input.groupId() == null || input.envId() == null))
            throw new IllegalArgumentException("请先选择" + label + "的用例组和环境");
        if (input.groupId() != null && repository.getCaseGroup(input.groupId()) == null)
            throw new IllegalArgumentException(label + "用例组不存在");
        if (input.envId() != null) repository.getEnv(input.envId());
        for (int position = 0; position < input.ids().size(); position++) {
            Long caseId = input.ids().get(position);
            if (!allowedRoles.contains(position)) {
                if (caseId != null) throw new IllegalArgumentException("当前模块未使用此请求步骤");
                continue;
            }
            if (caseId == null) { if (complete && requiredRoles.contains(position)) throw new IllegalArgumentException("请配置" + label + "所需请求"); continue; }
            ApiSpec spec = repository.getCase(caseId);
            if (input.groupId() == null || spec == null || !spec.enabled() || !Objects.equals(spec.groupId(), input.groupId()))
                throw new IllegalArgumentException("只能绑定当前" + label + "用例组中启用的用例");
        }
    }
    private Selection groupSelection(long group, Long environment) {
        var found = db.queryForList("SELECT "+String.join(",",bindingColumns)+" FROM " + scope + "_interface_group_binding WHERE group_id=?", group);
        List<Long> values = new ArrayList<>();
        List<ApiSpec> candidates = repository.listCases().stream().filter(c -> Objects.equals(c.groupId(), group) && c.enabled()).toList();
        if (found.isEmpty()) for (int i = 0; i < roleNames.size(); i++) values.add(allowedRoles.contains(i) ? unique(candidates, roleNames.get(i)) : null);
        else for (String key : bindingColumns) {
            Object value = found.getFirst().get(key);
            Long selected = value instanceof Number number ? number.longValue() : null;
            values.add(candidates.stream().anyMatch(c -> Objects.equals(c.id(), selected)) ? selected : null);
        }
        return new Selection(group,environment,fromIds(values));
    }
    public synchronized Binding binding(long groupId) {
        if (repository.getCaseGroup(groupId) == null) throw new IllegalArgumentException(label + "用例组不存在");
        Selection selected = groupSelection(groupId, selectedEnvironmentId());
        return selected.binding();
    }
    public synchronized Binding saveBinding(long groupId, Binding input) {
        if (input == null) throw new IllegalArgumentException("缺少用例组绑定");
        Selection bound = new Selection(groupId,null,input);
        validate(bound, false);
        tx.executeWithoutResult(status -> {
            writeBinding(bound);
            if (Objects.equals(selectedGroupId(), groupId))
                for (int i = 0; i < roleKeys.size(); i++) perf.putSetting(roleKeys.get(i), Objects.toString(bound.ids().get(i), ""));
        });
        return binding(groupId);
    }
    protected void writeBinding(Selection selection) {
        var args=new ArrayList<Long>(); args.add(selection.groupId());
        args.addAll(selection.ids().subList(0,bindingColumns.size()));
        String updates=String.join(",",bindingColumns.stream().map(col->col+"=excluded."+col).toList());
        db.update("INSERT INTO "+scope+"_interface_group_binding(group_id,"+String.join(",",bindingColumns)+") VALUES("
                +String.join(",",Collections.nCopies(args.size(),"?"))+") ON CONFLICT(group_id) DO UPDATE SET "+updates,args.toArray());
    }
    public synchronized Map<String,Object> select(Selection input) {
        if (input == null) throw new IllegalArgumentException("缺少" + label + "接口选择");
        Selection next = input.groupId() == null
                ? new Selection(null,input.envId(),null,null,null,null) : input;
        if (input.groupId() != null && input.ids().stream().allMatch(Objects::isNull))
            next = groupSelection(input.groupId(), input.envId());
        validate(next, false);
        final Selection chosen = next;
        tx.executeWithoutResult(status -> {
            perf.putSetting(groupKey, Objects.toString(chosen.groupId(), ""));
            perf.putSetting(environmentKey, Objects.toString(chosen.envId(), ""));
            for (int i = 0; i < roleKeys.size(); i++) perf.putSetting(roleKeys.get(i), Objects.toString(chosen.ids().get(i), ""));
            if (chosen.groupId() != null) writeBinding(chosen);
        });
        return state();
    }
    public synchronized Map<String,Object> state() {
        Map<String,Object> out = new LinkedHashMap<>();
        out.put("groups", repository.listCaseGroups()); out.put("envGroups", environmentGroups());
        out.put("environments", environments()); out.put("cases", repository.listCases()); out.put("selection", selection());
        return out;
    }
    public synchronized List<Map<String,Object>> environmentGroups() {
        return db.queryForList("SELECT id,name FROM " + scope + "_interface_env_group ORDER BY id");
    }
    public synchronized List<Map<String,Object>> environments() {
        return db.queryForList("SELECT e.id,e.name,e.is_default AS isDefault,e.strict_variables AS strictVariables,m.group_id AS groupId "
                + "FROM " + scope + "_api_env e LEFT JOIN " + scope + "_interface_env_membership m ON m.env_id=e.id ORDER BY e.sort_order,e.id");
    }
    public synchronized Map<String,Object> environment(long envId) {
        ApiEnv env = repository.getEnv(envId);
        Map<String,Object> out = new LinkedHashMap<>();
        out.put("id", env.id()); out.put("name", env.name()); out.put("isDefault", env.isDefault()); out.put("strictVariables", env.strictVariables());
        var groups = db.queryForList("SELECT group_id FROM " + scope + "_interface_env_membership WHERE env_id=?", Long.class, envId);
        out.put("groupId", groups.isEmpty() ? null : groups.getFirst()); out.put("variables", repository.getVars(envId));
        var sign = repository.getSignConfig(envId); Map<String,Object> safe = new LinkedHashMap<>();
        safe.put("enabled", sign.enabled()); safe.put("appId", sign.appId()); safe.put("nonce", sign.nonce()); safe.put("mgId", sign.mgId());
        safe.put("hasSecret", sign.appSecret() != null && !sign.appSecret().isBlank()); out.put("sign", safe);
        return out;
    }
    private static String name(String value) {
        if (value == null || value.isBlank() || value.trim().length() > 100) throw new IllegalArgumentException("名称需为1至100个字符");
        return value.trim();
    }
    public synchronized ApiCaseGroup saveGroup(Long groupId, GroupInput input) {
        if (input == null) throw new IllegalArgumentException("缺少分组");
        return tx.execute(status -> groupId == null ? repository.createCaseGroup(name(input.name()), input.envId())
                : repository.renameCaseGroup(groupId, name(input.name()), input.envId()));
    }
    public synchronized void deleteGroup(long groupId) {
        if (!repository.listCases().stream().filter(c -> Objects.equals(c.groupId(), groupId)).toList().isEmpty())
            throw new IllegalArgumentException("请先移走或删除组内用例，再删除分组");
        tx.executeWithoutResult(status -> {
            repository.deleteCaseGroup(groupId); db.update("DELETE FROM " + scope + "_interface_group_binding WHERE group_id=?", groupId);
            if (Objects.equals(selectedGroupId(), groupId)) { perf.putSetting(groupKey, ""); roleKeys.forEach(key -> perf.putSetting(key, "")); }
        });
    }
    public synchronized Map<String,Object> saveEnvironmentGroup(Long groupId, String label) {
        String clean = name(label);
        if (groupId == null) {
            db.update("INSERT INTO " + scope + "_interface_env_group(name) VALUES(?)", clean);
            return db.queryForMap("SELECT id,name FROM " + scope + "_interface_env_group WHERE name=?", clean);
        }
        if (db.update("UPDATE " + scope + "_interface_env_group SET name=? WHERE id=?", clean, groupId) != 1)
            throw new IllegalArgumentException("环境分组不存在");
        return Map.of("id", groupId, "name", clean);
    }
    public synchronized void deleteEnvironmentGroup(long groupId) {
        tx.executeWithoutResult(status -> {
            db.update("DELETE FROM " + scope + "_interface_env_membership WHERE group_id=?", groupId);
            db.update("DELETE FROM " + scope + "_interface_env_group WHERE id=?", groupId);
        });
    }
    public synchronized Map<String,Object> saveEnvironment(Long environment, EnvInput input) {
        if (input == null) throw new IllegalArgumentException("缺少环境设置");
        return tx.execute(status -> {
            if (input.groupId() != null && db.queryForObject("SELECT count(*) FROM " + scope + "_interface_env_group WHERE id=?", Integer.class, input.groupId()) != 1)
                throw new IllegalArgumentException("环境分组不存在");
            long target = environment == null ? repository.createEnv(name(input.name())).id() : environment;
            if (environment != null) repository.renameEnv(target, name(input.name()));
            repository.setEnvStrict(target, input.strictVariables());
            if (input.variables() != null) repository.saveVars(target, input.variables().base(), input.variables().header(), input.variables().body());
            if (input.sign() != null) { var sign = input.sign(); repository.saveSignConfig(target, sign.enabled(), sign.appId(), sign.appSecret(), sign.nonce(), sign.mgId()); }
            db.update("INSERT INTO " + scope + "_interface_env_membership(env_id,group_id) VALUES(?,?) ON CONFLICT(env_id) DO UPDATE SET group_id=excluded.group_id", target, input.groupId());
            return environment(target);
        });
    }
    public synchronized void deleteEnvironment(long envId) {
        tx.executeWithoutResult(status -> {
            repository.deleteEnv(envId); db.update("DELETE FROM " + scope + "_interface_env_membership WHERE env_id=?", envId);
            if (Objects.equals(selectedEnvironmentId(), envId)) perf.putSetting(environmentKey, "");
        });
    }
    public synchronized ApiSpec saveCase(Long caseId, ApiSpec input) {
        if (input == null || input.groupId() == null) throw new IllegalArgumentException("请先选择用例分组");
        if (repository.getCaseGroup(input.groupId()) == null) throw new IllegalArgumentException(label + "用例组不存在");
        return tx.execute(status -> {
            if (caseId == null) return repository.createCase(input);
            ApiSpec before = repository.getCase(caseId);
            ApiSpec saved = repository.updateCase(caseId, input);
            if (!saved.enabled() || !Objects.equals(before.groupId(), saved.groupId())) unlinkCase(caseId);
            return saved;
        });
    }
    public synchronized void deleteCase(long caseId) {
        tx.executeWithoutResult(status -> {
            repository.deleteCase(caseId);
            unlinkCase(caseId);
        });
    }
    private void unlinkCase(long caseId) {
        for (String column : bindingColumns)
            db.update("UPDATE " + scope + "_interface_group_binding SET " + column + "=NULL WHERE " + column + "=?", caseId);
        for (String key : roleKeys) if (Objects.equals(id(perf.getSetting(key)), caseId)) perf.putSetting(key, "");
    }
    protected static Long unique(List<ApiSpec> cases, String label) {
        var hits = cases.stream().filter(c -> c.enabled() && label.equals(c.name())).toList();
        return hits.size() == 1 ? hits.getFirst().id() : null;
    }
}
