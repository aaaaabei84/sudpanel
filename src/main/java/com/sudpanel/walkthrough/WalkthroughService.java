package com.sudpanel.walkthrough;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.walkthrough.WalkthroughLogWindow.Snapshot;
import com.sudpanel.walkthrough.WalkthroughLogWindow.Delta;
import com.sudpanel.model.*;
import com.sudpanel.point.TestPointRepository;
import java.sql.*;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.http.HttpStatus;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

/** 两方向共用的人工走查；只读手机日志，所有进度与证据独立持久化。 */
@Service
public class WalkthroughService {
    public record StartRequest(String deviceSerial, List<Long> pointIds, String gameName, String appVersion,
                               String environment, String note, Long parentRunId) {}
    public record ActionRequest(Long expectedPointId, Long expectedRevision, String note, String result) {}
    public record ConfigInput(String name, List<Long> pointIds, String gameName, String appVersion,
                              String environment, String note) {}
    public record WalkConfig(long id, String name, List<Long> pointIds, String gameName, String appVersion,
                             String environment, String note, String updatedAt) {}
    public record WalkAttempt(long id, long pointId, int ordinal, String startedAt, String endedAt,
                              String log, int hitCount, String warning) {}
    public record WalkResult(long pointId, String result, String note, String log, TestPoint point,
                             String createdAt, Long attemptId) {}
    public record WalkRun(long id, long runId, String status, long revision, int index, int done, int total,
                          TestPoint current, List<TestPoint> points, String pendingLog, String captureStartedAt,
                          String captureEndedAt, List<WalkAttempt> attempts, List<WalkResult> results,
                          String deviceSerial, String gameName, String appVersion, String environment,
                          String note, Long parentRunId, String startTime, String endTime, String notice) {}
    private record State(long id, String status, long revision, int index, List<TestPoint> points,
                         List<WalkResult> results, String baseline, boolean boundaryValid, String pendingLog,
                         String captureStartedAt, String captureEndedAt, String deviceSerial, String gameName,
                         String appVersion, String environment, String note, Long parentRunId,
                         String startTime, String endTime, String notice) {}
    private static final int MAX_LOG = 2 * 1024 * 1024;
    private final JdbcTemplate jdbc;
    private final TestPointRepository points;
    private final WalkthroughLogWindow logWindow;
    private final ObjectMapper json;
    private final TransactionTemplate transaction;
    private final AtomicInteger owners = new AtomicInteger();

    public WalkthroughService(JdbcTemplate jdbc, TestPointRepository points, AdbClient adb, ObjectMapper json) {
        this.jdbc=jdbc; this.points=points; this.logWindow=new WalkthroughLogWindow(adb,json); this.json=json;
        this.transaction=new TransactionTemplate(new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
        transaction.executeWithoutResult(tx -> {
            jdbc.execute("""
                CREATE TABLE IF NOT EXISTS walkthrough_run (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, device_serial TEXT NOT NULL, status TEXT NOT NULL,
                  revision INTEGER NOT NULL DEFAULT 0, point_index INTEGER NOT NULL DEFAULT 0,
                  points_json TEXT NOT NULL, results_json TEXT NOT NULL DEFAULT '[]', baseline TEXT,
                  boundary_valid INTEGER NOT NULL DEFAULT 0, pending_log TEXT, capture_started_at TEXT,
                  capture_ended_at TEXT, game_name TEXT NOT NULL DEFAULT '', app_version TEXT NOT NULL DEFAULT '',
                  environment TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', parent_run_id INTEGER,
                  start_time TEXT NOT NULL, end_time TEXT, notice TEXT)
                """);
            jdbc.execute("""
                CREATE TABLE IF NOT EXISTS walkthrough_attempt (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, point_id INTEGER NOT NULL,
                  point_index INTEGER NOT NULL, ordinal INTEGER NOT NULL, started_at TEXT NOT NULL,
                  ended_at TEXT NOT NULL, log TEXT NOT NULL, hit_count INTEGER NOT NULL, warning TEXT,
                  UNIQUE(run_id,point_index,ordinal))
                """);
            jdbc.execute("CREATE INDEX IF NOT EXISTS idx_walkthrough_attempt_run ON walkthrough_attempt(run_id,id)");
            jdbc.execute("""
                CREATE TABLE IF NOT EXISTS walkthrough_config (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, point_ids_json TEXT NOT NULL,
                  game_name TEXT NOT NULL DEFAULT '', app_version TEXT NOT NULL DEFAULT '',
                  environment TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)
                """);
            jdbc.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_walkthrough_active_device ON walkthrough_run(device_serial) WHERE status IN ('RUNNING','PAUSED')");
            jdbc.update("UPDATE walkthrough_run SET status='PAUSED',revision=revision+1,boundary_valid=0,baseline=NULL,notice=? WHERE status='RUNNING'",
                    "平台已重启，走查已暂停；恢复后重新建立本项日志边界，请再次操作并采集。");
        });
    }

    /** 仅在实际操作中持执行权；静止的人工清单不阻止用户备份。 */
    public boolean hasExecutionOwner() { return owners.get() > 0; }

    public synchronized List<WalkRun> list() {
        List<Long> ids=jdbc.queryForList("SELECT id FROM walkthrough_run ORDER BY id DESC",Long.class);
        return ids.stream().map(this::load).map(this::summary).toList();
    }
    public synchronized WalkRun get(long id) { return view(load(id)); }

    public synchronized WalkRun start(StartRequest request) {
        if (request==null) throw new IllegalArgumentException("请填写走查参数");
        String serial=required(request.deviceSerial(),256,"请选择设备");
        List<Long> ids=request.pointIds();
        if(ids==null || ids.isEmpty() || ids.size()>500 || ids.stream().anyMatch(x -> x==null || x<=0))
            throw new IllegalArgumentException("请选择1至500项有效测试点");
        if(new HashSet<>(ids).size()!=ids.size())throw new IllegalArgumentException("测试点不能重复选择，请先移除重复项");
        List<TestPoint> available=points.findAll();
        Map<Long,TestPoint> byId=new HashMap<>(); available.forEach(p -> byId.put(p.id(),p));
        List<TestPoint> plan=new ArrayList<>();
        for(Long id:ids) {
            TestPoint point=byId.get(id);
            if(point==null || !point.enabled()) throw new IllegalArgumentException("所选测试点已被删除或停用，请刷新后重选");
            plan.add(point);
        }
        String game=bounded(request.gameName(),200,"游戏名称"), version=bounded(request.appVersion(),200,"测试版本");
        String environment=bounded(request.environment(),200,"测试环境"), note=bounded(request.note(),4000,"备注");
        if(request.parentRunId()!=null) get(request.parentRunId());
        assertDeviceFree(serial);
        owners.incrementAndGet();
        try {
            Snapshot read=logWindow.read(serial); String at=now();
            long id=transaction.execute(tx -> {
                assertDeviceFree(serial);
                return insert("""
                    INSERT INTO walkthrough_run(device_serial,status,points_json,baseline,boundary_valid,
                      capture_started_at,game_name,app_version,environment,note,parent_run_id,start_time,notice)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """, serial,read.warning()==null?"RUNNING":"PAUSED",write(plan),logWindow.boundary(read),
                    read.warning()==null?1:0,read.capturedAt(),game,version,environment,note,request.parentRunId(),at,read.warning());
            });
            return get(id);
        } catch(DataAccessException failed) {
            // 另一个提交若先取得设备唯一活动位，转成可操作409；其余存储错误仍原样交诊断层。
            try { assertDeviceFree(serial); }
            catch(ResponseStatusException occupied) { throw occupied; }
            catch(RuntimeException ignored) { /* 不以二次读故障掩盖原存储错误。 */ }
            throw failed;
        } finally { owners.decrementAndGet(); }
    }

    public synchronized WalkRun capture(long id, ActionRequest request) {
        State state=action(id,request,true,"RUNNING");
        owners.incrementAndGet();
        try {
            Snapshot read=logWindow.read(state.deviceSerial()); String ended=read.capturedAt()==null?now():read.capturedAt();
            Delta delta=read.warning()!=null?new Delta("",read.warning()):
                    !state.boundaryValid()?new Delta("","本项日志起点未建立，本次仅重建边界；请重新执行操作后采集。"):
                    logWindow.difference(state.baseline(),read);
            TestPoint capturePoint=state.points().get(state.index());
            String captureKeyword=capturePoint.keyword()==null||capturePoint.keyword().isBlank()?capturePoint.stateName():capturePoint.keyword();
            String log=captureKeyword==null||captureKeyword.isBlank()?"":delta.text().lines()
                    .filter(line -> line.contains(captureKeyword)).collect(java.util.stream.Collectors.joining("\n"));
            String warning=delta.warning();
            if(log.length()>MAX_LOG) {
                log=log.substring(log.length()-MAX_LOG);
                warning=join(warning,"本次日志超过200万字符，仅保留末尾；证据不完整，请缩短采集时间后重测。");
            }
            TestPoint point=state.points().get(state.index());
            String finalLog=log, finalWarning=warning;
            transaction.executeWithoutResult(tx -> {
                int ordinal=jdbc.queryForObject("SELECT COALESCE(MAX(ordinal),0)+1 FROM walkthrough_attempt WHERE run_id=? AND point_index=?",Integer.class,id,state.index());
                insert("INSERT INTO walkthrough_attempt(run_id,point_id,point_index,ordinal,started_at,ended_at,log,hit_count,warning) VALUES(?,?,?,?,?,?,?,?,?)",
                        id,point.id(),state.index(),ordinal,state.captureStartedAt()==null?ended:state.captureStartedAt(),ended,finalLog,hits(finalLog,point),finalWarning);
                // 失锚/失败后不能重放整段旧缓冲；读成功时仅重建边界，下一次才采新行。
                boolean rebuild=read.warning()==null && finalWarning!=null;
                int changed=jdbc.update("""
                    UPDATE walkthrough_run SET revision=revision+1,pending_log=?,capture_ended_at=?,notice=?,
                      baseline=?,boundary_valid=?,capture_started_at=? WHERE id=? AND revision=? AND status='RUNNING'
                    """,finalLog,read.capturedAt(),finalWarning,rebuild?logWindow.boundary(read):state.baseline(),
                        read.warning()!=null?0:1,rebuild?ended:state.captureStartedAt(),id,state.revision());
                if(changed!=1) throw conflict();
            });
            return get(id);
        } finally { owners.decrementAndGet(); }
    }

    public synchronized WalkRun judge(long id,ActionRequest request) {
        if(request==null || !("PASS".equals(request.result()) || "FAIL".equals(request.result())))
            throw new IllegalArgumentException("判定只能选择通过或失败");
        return advance(id,request,request.result());
    }
    public synchronized WalkRun skip(long id,ActionRequest request) { return advance(id,request,"SKIP"); }

    private WalkRun advance(long id,ActionRequest request,String result) {
        State state=action(id,request,true,"RUNNING");
        WalkAttempt attempt=latestAttempt(id,state.index());
        if(!"SKIP".equals(result) && (attempt==null || state.pendingLog()==null))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"请先采集本项日志，再人工判定");
        if("PASS".equals(result) && attempt.warning()!=null)
            throw new ResponseStatusException(HttpStatus.CONFLICT,"本次采集存在日志缺失或读取失败，不能记为通过；请重新操作并采集，或选择失败/跳过");
        String note=bounded(request.note(),4000,"判定备注");
        owners.incrementAndGet();
        try {
            int next=state.index()+1; boolean completed=next==state.points().size(); String at=now();
            Snapshot read=completed?new Snapshot("",null,null):logWindow.read(state.deviceSerial());
            List<WalkResult> results=new ArrayList<>(state.results());
            TestPoint point=state.points().get(state.index());
            results.add(new WalkResult(point.id(),result,note,state.pendingLog()==null?"":state.pendingLog(),point,at,attempt==null?null:attempt.id()));
            transaction.executeWithoutResult(tx -> {
                int changed=jdbc.update("""
                    UPDATE walkthrough_run SET status=?,revision=revision+1,point_index=?,results_json=?,
                      baseline=?,boundary_valid=?,pending_log=NULL,capture_started_at=?,capture_ended_at=NULL,
                      end_time=?,notice=? WHERE id=? AND revision=? AND status='RUNNING'
                    """,completed?"COMPLETED":read.warning()==null?"RUNNING":"PAUSED",next,write(results),logWindow.boundary(read),
                        completed?0:read.warning()==null?1:0,completed?null:read.capturedAt(),completed?at:null,read.warning(),id,state.revision());
                if(changed!=1) throw conflict();
            });
            return get(id);
        } finally { owners.decrementAndGet(); }
    }

    public synchronized WalkRun pause(long id,ActionRequest request) {
        State state=action(id,request,false,"RUNNING");
        return transition(state,"PAUSED",false,"走查已暂停；恢复将重建本项日志边界，请恢复后重新操作并采集。",null);
    }
    public synchronized WalkRun resume(long id,ActionRequest request) {
        State state=action(id,request,false,"PAUSED");
        owners.incrementAndGet();
        try {
            Snapshot read=logWindow.read(state.deviceSerial());
            return transition(state,read.warning()==null?"RUNNING":"PAUSED",read.warning()==null,
                    read.warning()==null?"已恢复并重新建立本项日志起点，请执行本项操作后采集。":read.warning(),read);
        } finally { owners.decrementAndGet(); }
    }
    public synchronized WalkRun stop(long id,ActionRequest request) {
        State state=action(id,request,false,"RUNNING","PAUSED");
        return transition(state,"STOPPED",false,"本轮已结束，未执行项保留为未完成，可从历史另开一轮重测。",null);
    }
    private WalkRun transition(State state,String status,boolean valid,String notice,Snapshot read) {
        transaction.executeWithoutResult(tx -> {
            int changed=jdbc.update("""
                UPDATE walkthrough_run SET status=?,revision=revision+1,boundary_valid=?,baseline=?,notice=?,
                  pending_log=?,capture_started_at=?,capture_ended_at=?,end_time=? WHERE id=? AND revision=?
                """,status,valid?1:0,read==null?null:logWindow.boundary(read),notice,
                    read==null?state.pendingLog():null,read==null?state.captureStartedAt():read.capturedAt(),
                    read==null?state.captureEndedAt():null,"STOPPED".equals(status)?now():state.endTime(),state.id(),state.revision());
            if(changed!=1) throw conflict();
        });
        return get(state.id());
    }

    private State action(long id,ActionRequest request,boolean requirePoint,String... statuses) {
        if(request==null || request.expectedRevision()==null || request.expectedRevision()<0)
            throw new IllegalArgumentException("缺少走查修订号，请刷新后重试");
        if(requirePoint && request.expectedPointId()==null) throw new IllegalArgumentException("缺少当前测试点，请刷新后重试");
        State state=load(id);
        if(state.revision()!=request.expectedRevision() || !Arrays.asList(statuses).contains(state.status())) throw conflict();
        if(requirePoint && (state.index()>=state.points().size() || !Objects.equals(request.expectedPointId(),state.points().get(state.index()).id()))) throw conflict();
        return state;
    }
    private void assertDeviceFree(String serial) {
        Integer count=jdbc.queryForObject("SELECT COUNT(*) FROM walkthrough_run WHERE device_serial=? AND status IN ('RUNNING','PAUSED')",Integer.class,serial);
        if(count!=null && count>0) throw new ResponseStatusException(HttpStatus.CONFLICT,"该设备已有未完成走查，请继续或结束原走查");
    }
    private State load(long id) {
        List<State> found=jdbc.query("SELECT * FROM walkthrough_run WHERE id=?",(r,n) -> new State(r.getLong("id"),r.getString("status"),r.getLong("revision"),r.getInt("point_index"),
            decode(r.getString("points_json"),new TypeReference<List<TestPoint>>(){}),decode(r.getString("results_json"),new TypeReference<List<WalkResult>>(){}),
            r.getString("baseline"),r.getInt("boundary_valid")==1,r.getString("pending_log"),r.getString("capture_started_at"),r.getString("capture_ended_at"),
            r.getString("device_serial"),r.getString("game_name"),r.getString("app_version"),r.getString("environment"),r.getString("note"),
            r.getObject("parent_run_id")==null?null:r.getLong("parent_run_id"),r.getString("start_time"),r.getString("end_time"),r.getString("notice")),id);
        if(found.isEmpty()) throw new NoSuchElementException("走查记录不存在");
        State s=found.getFirst();
        if(s.index()<0 || s.index()>s.points().size() || s.results().size()!=s.index())
            throw new IllegalStateException("走查记录结构不完整，已拒绝继续，请使用备份恢复");
        return s;
    }
    private WalkRun view(State s) {
        return new WalkRun(s.id(),s.id(),s.status(),s.revision(),s.index(),s.results().size(),s.points().size(),
            s.index()<s.points().size()?s.points().get(s.index()):null,s.points(),s.pendingLog(),s.captureStartedAt(),s.captureEndedAt(),attempts(s.id()),s.results(),
            s.deviceSerial(),s.gameName(),s.appVersion(),s.environment(),s.note(),s.parentRunId(),s.startTime(),s.endTime(),s.notice());
    }
    /** 历史选择列表只含摘要；打开单条GET详情才读取全部证据，避免2MiB日志按历史条数放大。 */
    private WalkRun summary(State s) {
        List<WalkResult> summaries=s.results().stream().map(r -> new WalkResult(r.pointId(),r.result(),r.note(),"",r.point(),r.createdAt(),r.attemptId())).toList();
        return new WalkRun(s.id(),s.id(),s.status(),s.revision(),s.index(),s.results().size(),s.points().size(),
            s.index()<s.points().size()?s.points().get(s.index()):null,s.points(),null,s.captureStartedAt(),s.captureEndedAt(),List.of(),summaries,
            s.deviceSerial(),s.gameName(),s.appVersion(),s.environment(),s.note(),s.parentRunId(),s.startTime(),s.endTime(),s.notice());
    }
    private List<WalkAttempt> attempts(long id) { return jdbc.query("SELECT * FROM walkthrough_attempt WHERE run_id=? ORDER BY id",(r,n)->attempt(r),id); }
    private WalkAttempt latestAttempt(long id,int index) {
        List<WalkAttempt> all=jdbc.query("SELECT * FROM walkthrough_attempt WHERE run_id=? AND point_index=? ORDER BY id DESC LIMIT 1",(r,n)->attempt(r),id,index);
        return all.isEmpty()?null:all.getFirst();
    }
    private WalkAttempt attempt(ResultSet r)throws SQLException {return new WalkAttempt(r.getLong("id"),r.getLong("point_id"),r.getInt("ordinal"),r.getString("started_at"),r.getString("ended_at"),r.getString("log"),r.getInt("hit_count"),r.getString("warning"));}
    private static int hits(String log,TestPoint point) {String keyword=point.keyword()==null||point.keyword().isBlank()?point.stateName():point.keyword();if(keyword==null||keyword.isBlank())return 0;return (int)log.lines().filter(line->line.contains(keyword)).count();}
    private long insert(String sql,Object... args) {
        Long id=jdbc.execute((ConnectionCallback<Long>) connection -> {
            try(PreparedStatement statement=connection.prepareStatement(sql)) {for(int i=0;i<args.length;i++)statement.setObject(i+1,args[i]);statement.executeUpdate();}
            try(Statement statement=connection.createStatement();ResultSet result=statement.executeQuery("SELECT last_insert_rowid()")){if(!result.next())throw new SQLException("missing inserted id");return result.getLong(1);}
        });
        return Objects.requireNonNull(id);
    }
    private String write(Object value) {try{return json.writeValueAsString(value);}catch(Exception e){throw new IllegalStateException("走查快照无法保存",e);}}
    private <T>T decode(String value,TypeReference<T> type) {try{return json.readValue(value,type);}catch(Exception e){throw new IllegalStateException("走查快照已损坏，已拒绝修改",e);}}
    private static ResponseStatusException conflict(){return new ResponseStatusException(HttpStatus.CONFLICT,"走查状态已变化，请刷新后重试；本次未执行");}
    private static String now(){return Instant.now().toString();}
    private static String required(String value,int limit,String label){String v=bounded(value,limit,label).trim();if(v.isEmpty())throw new IllegalArgumentException(label);return v;}
    private static String bounded(String value,int limit,String label){String v=value==null?"":value;if(v.length()>limit || v.indexOf('\0')>=0)throw new IllegalArgumentException(label+"内容过长或格式无效");return v;}
    private static String join(String first,String second){return first==null?second:first+"；"+second;}

    /** 保存的是选点组合与默认说明，加载永远不会创建运行或读取设备。 */
    public synchronized List<WalkConfig> configs() {
        return jdbc.query("SELECT * FROM walkthrough_config ORDER BY id DESC",(r,n) -> new WalkConfig(
            r.getLong("id"),r.getString("name"),decode(r.getString("point_ids_json"),new TypeReference<List<Long>>(){}),
            r.getString("game_name"),r.getString("app_version"),r.getString("environment"),r.getString("note"),r.getString("updated_at")));
    }
    public synchronized WalkConfig createConfig(ConfigInput input) {
        ConfigInput checked=checkedConfig(input);
        long id=transaction.execute(tx -> insert("INSERT INTO walkthrough_config(name,point_ids_json,game_name,app_version,environment,note,updated_at) VALUES(?,?,?,?,?,?,?)",
            checked.name(),write(checked.pointIds()),checked.gameName(),checked.appVersion(),checked.environment(),checked.note(),now()));
        return config(id);
    }
    public synchronized WalkConfig updateConfig(long id,ConfigInput input) {
        ConfigInput checked=checkedConfig(input);
        if(jdbc.update("UPDATE walkthrough_config SET name=?,point_ids_json=?,game_name=?,app_version=?,environment=?,note=?,updated_at=? WHERE id=?",
            checked.name(),write(checked.pointIds()),checked.gameName(),checked.appVersion(),checked.environment(),checked.note(),now(),id)!=1)
            throw new NoSuchElementException("走查方案不存在");
        return config(id);
    }
    public synchronized void deleteConfig(long id) {
        if(jdbc.update("DELETE FROM walkthrough_config WHERE id=?",id)!=1)throw new NoSuchElementException("走查方案不存在");
    }
    private WalkConfig config(long id) {return configs().stream().filter(c -> c.id()==id).findFirst().orElseThrow(() -> new NoSuchElementException("走查方案不存在"));}
    private ConfigInput checkedConfig(ConfigInput input) {
        if(input==null)throw new IllegalArgumentException("请填写走查方案");
        String name=required(input.name()==null?null:input.name().trim(),200,"请填写方案名称（最多200字）");
        List<Long> ids=input.pointIds();
        if(ids==null || ids.isEmpty() || ids.size()>500 || ids.stream().anyMatch(id -> id==null || id<=0) || new HashSet<>(ids).size()!=ids.size())
            throw new IllegalArgumentException("方案请选择1至500项不重复的有效测试点");
        Set<Long> available=new HashSet<>();pointList(false).forEach(p -> available.add(p.id()));
        if(!available.containsAll(ids))throw new IllegalArgumentException("方案包含已删除或停用测试点，请刷新后重选");
        return new ConfigInput(name,List.copyOf(ids),bounded(input.gameName(),200,"游戏名称"),bounded(input.appVersion(),200,"测试版本"),
            bounded(input.environment(),200,"测试环境"),bounded(input.note(),4000,"方案备注"));
    }

    public synchronized List<TestPoint> pointList(boolean all) {return points.findAll().stream().filter(p->all||p.enabled()).toList();}
    public synchronized TestPoint createPoint(TestPoint input) {
        validatePoint(input); String group=group(input);
        return points.insert(new TestPoint(null,input.direction(),group,points.nextSeq(group),input.stateName().trim(),input.stateName().trim(),
            input.description().trim(),input.dataSchema(),TriggerType.MANUAL,keyword(input),input.prompt(),JudgeMode.MANUAL,false,input.enabled(),1));
    }
    public synchronized TestPoint updatePoint(long id,TestPoint input) {
        validatePoint(input); TestPoint old=pointList(true).stream().filter(p->p.id()==id).findFirst().orElseThrow(()->new NoSuchElementException("测试点不存在"));
        if(input.direction()!=old.direction())throw new IllegalArgumentException("测试点方向不能更改，请新增另一方向测试点");
        jdbc.update("UPDATE test_point SET grp=?,state_name=?,description=?,data_schema=?,keyword=?,prompt=?,enabled=? WHERE id=?",
            group(input),input.stateName().trim(),input.description().trim(),input.dataSchema(),keyword(input),input.prompt(),input.enabled()?1:0,id);
        return pointList(true).stream().filter(p->p.id()==id).findFirst().orElseThrow();
    }
    public synchronized void deletePoint(long id) {
        // 只删当前定义；历史使用自己的完整快照，旧结果也不做级联操作。
        if(jdbc.update("DELETE FROM test_point WHERE id=?",id)!=1)throw new NoSuchElementException("测试点不存在");
    }
    private void validatePoint(TestPoint p) {
        if(p==null||p.direction()==null)throw new IllegalArgumentException("请选择测试点方向");
        required(p.stateName(),300,"请填写状态名");required(p.description(),300,"请填写测试点名称");bounded(p.prompt(),4000,"操作说明");bounded(p.keyword(),300,"关键字");
        String schema=bounded(p.dataSchema(),100000,"字段结构");
        // 旧定义允许 seatIndex / isIn=true 等人工核对文字，不能因改名而拒绝旧值。
        if(schema.stripLeading().startsWith("{")||schema.stripLeading().startsWith("["))
            try{json.readTree(schema);}catch(Exception e){throw new IllegalArgumentException("以{或[开头的字段结构必须是合法JSON；也可填写普通核对文字");}
    }
    private static String keyword(TestPoint p){return p.keyword()==null||p.keyword().isBlank()?p.stateName().trim():p.keyword().trim();}
    private static String group(TestPoint p){String g=p.group();if(g==null||g.isBlank())return p.direction()==Direction.APPTOMG?"apptomg":"mgtoapp_game";return required(g,100,"分组名");}
}
