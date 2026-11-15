package com.sudpanel.perf;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

/** 增量自动记录及用户命名快照；逐点持久化，历史分页与完整导出共享同一数据。 */
@Repository
public class PerfMonitorRecords {
    public static final int PAGE_SIZE = 300;
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final TransactionTemplate transaction;

    public record Archive(String sessionId, String device, String packageName, long sampleIntervalMs,
                          String startedAt, String endedAt, long durationMs, List<PerfLiveSamples.Entry> samples,
                          List<com.fasterxml.jackson.databind.JsonNode> threadEvidence) {
        public Archive(String sessionId,String device,String pkg,long interval,String start,String end,long duration,List<PerfLiveSamples.Entry> samples){
            this(sessionId,device,pkg,interval,start,end,duration,samples,List.of());
        }
    }
    public record Summary(String id, String gameName, String note, String device, String packageName,
                          long sampleIntervalMs, String startedAt, String endedAt, long durationMs,
                          long sampleCount, String savedAt, boolean autoSaved, String captureState, String stopReason) {}
    public record AutoProgress(String id,long revision,int fromCount,int totalCount,List<PerfLiveSamples.Entry> samples,
                               String endedAt,long durationMs,String state,String message) {}
    public record ExportSnapshot(Summary record,Archive archive) {}

    public record Page(List<Summary> records, long total, int offset, int limit) {}
    public record Detail(Summary record, PerfLiveSamples.Snapshot liveSampling, int offset) {}

    public PerfMonitorRecords(JdbcTemplate jdbc, ObjectMapper json) {
        this.jdbc = jdbc; this.json = json;
        this.transaction = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS perf_monitor_record (
                  id TEXT PRIMARY KEY, save_key TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
                  game_name TEXT NOT NULL, note TEXT NOT NULL, device TEXT NOT NULL, package_name TEXT NOT NULL,
                  sample_interval_ms INTEGER NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL,
                  duration_ms INTEGER NOT NULL, sample_count INTEGER NOT NULL, saved_at TEXT NOT NULL
                )
                """);
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS perf_monitor_record_sample (
                  record_id TEXT NOT NULL, seq INTEGER NOT NULL, sample_json TEXT NOT NULL,
                  PRIMARY KEY (record_id, seq)
                )
                """);
        jdbc.execute("CREATE TABLE IF NOT EXISTS perf_monitor_thread_event(id INTEGER PRIMARY KEY,record_id TEXT NOT NULL,payload TEXT NOT NULL)");
        jdbc.execute("CREATE INDEX IF NOT EXISTS ix_monitor_thread_record ON perf_monitor_thread_event(record_id)");
        jdbc.execute("CREATE TRIGGER IF NOT EXISTS tr_monitor_thread_delete AFTER DELETE ON perf_monitor_record BEGIN DELETE FROM perf_monitor_thread_event WHERE record_id=OLD.id; END");
        var columns=jdbc.query("PRAGMA table_info(perf_monitor_record)",(r,n)->r.getString("name"));
        if(!columns.contains("auto_saved"))jdbc.execute("ALTER TABLE perf_monitor_record ADD COLUMN auto_saved INTEGER NOT NULL DEFAULT 0");
        if(!columns.contains("capture_state"))jdbc.execute("ALTER TABLE perf_monitor_record ADD COLUMN capture_state TEXT NOT NULL DEFAULT 'SAVED'");
        if(!columns.contains("stop_reason"))jdbc.execute("ALTER TABLE perf_monitor_record ADD COLUMN stop_reason TEXT NOT NULL DEFAULT ''");
        if(!columns.contains("progress_revision"))jdbc.execute("ALTER TABLE perf_monitor_record ADD COLUMN progress_revision INTEGER NOT NULL DEFAULT 0");
        jdbc.execute("CREATE INDEX IF NOT EXISTS ix_perf_monitor_record_saved ON perf_monitor_record(saved_at DESC,id)");
        jdbc.execute("CREATE TRIGGER IF NOT EXISTS tr_perf_monitor_record_delete AFTER DELETE ON perf_monitor_record BEGIN DELETE FROM perf_monitor_record_sample WHERE record_id=OLD.id; END");
    }

    public Summary save(Archive archive, String name, String note, String saveKey) {
        String game = name == null ? "" : name.trim();
        String remark = note == null ? "" : note.trim();
        if (game.isEmpty() || game.length() > 100) throw new IllegalArgumentException("请填写游戏名称，最多100个字符");
        if (remark.length() > 2000) throw new IllegalArgumentException("备注最多2000个字符");
        requireUuid(saveKey, "保存请求标识无效，请重新打开保存窗口");
        if (archive.samples().isEmpty()) throw new IllegalArgumentException("当前没有可保存的采样记录");
        return transaction.execute(status -> {
            var existing = jdbc.query("SELECT * FROM perf_monitor_record WHERE save_key=?", this::summary, saveKey);
            if (!existing.isEmpty()) return existing.getFirst();
            String id = UUID.randomUUID().toString(), now = Instant.now().toString();
            jdbc.update("INSERT INTO perf_monitor_record(id,save_key,session_id,game_name,note,device,package_name,sample_interval_ms,started_at,ended_at,duration_ms,sample_count,saved_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    id, saveKey, archive.sessionId(), game, remark, archive.device(), archive.packageName(),
                    archive.sampleIntervalMs(), archive.startedAt(), archive.endedAt(), archive.durationMs(), archive.samples().size(), now);
            jdbc.batchUpdate("INSERT INTO perf_monitor_record_sample(record_id,seq,sample_json) VALUES(?,?,?)",
                    archive.samples(), 500, (statement, entry) -> {
                        statement.setString(1, id); statement.setLong(2, entry.index());
                        try { statement.setString(3, json.writeValueAsString(entry.sample())); }
                        catch (JsonProcessingException failure) { throw new SQLException("无法保存监测采样", failure); }
                    });
            for(var event:archive.threadEvidence())saveThreadEvidence(id,event);
            return get(id);
        });
    }

    /** 自动记录从开始即有独立身份；新会话和清空均新建，旧数据保留在历史中。 */
    public void openAuto(String id,String sessionId,String device,String pkg,long interval,String startedAt){
        requireUuid(id,"自动记录标识无效");
        jdbc.update("INSERT INTO perf_monitor_record(id,save_key,session_id,game_name,note,device,package_name,sample_interval_ms,started_at,ended_at,duration_ms,sample_count,saved_at,auto_saved,capture_state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,'STARTING')",
                id,id,sessionId,"自动监测 "+startedAt,"",device,pkg,interval,startedAt,startedAt,0,0,startedAt);
    }

    /** 增量点和进度同事务提交；较旧的并发检查点不能回退新进度。 */
    public synchronized void checkpoint(AutoProgress p){
        transaction.executeWithoutResult(status->{
            var headers=jdbc.query("SELECT sample_count,progress_revision,auto_saved FROM perf_monitor_record WHERE id=?",(r,n)->new long[]{r.getLong(1),r.getLong(2),r.getLong(3)},p.id());
            if(headers.isEmpty()||headers.getFirst()[2]!=1)throw new IllegalStateException("自动监测记录不存在");
            long[] old=headers.getFirst();if(p.revision()<=old[1])return;
            if(old[0]<p.fromCount()||p.totalCount()!=p.fromCount()+p.samples().size()||p.totalCount()<old[0])throw new IllegalStateException("自动记录进度不连续，未覆盖已有数据");
            for(int i=0;i<p.samples().size();i++)if(p.samples().get(i).index()!=p.fromCount()+i+1L)throw new IllegalStateException("自动采样序号不连续");
            var additions=p.samples().stream().filter(e->e.index()>old[0]).toList();
            jdbc.batchUpdate("INSERT INTO perf_monitor_record_sample(record_id,seq,sample_json) VALUES(?,?,?)",additions,500,(statement,entry)->{
                statement.setString(1,p.id());statement.setLong(2,entry.index());
                try{statement.setString(3,json.writeValueAsString(entry.sample()));}catch(JsonProcessingException e){throw new SQLException("自动采样序列化失败",e);}
            });
            Long count=jdbc.queryForObject("SELECT COUNT(*) FROM perf_monitor_record_sample WHERE record_id=?",Long.class,p.id());
            if(count==null||count!=p.totalCount())throw new IllegalStateException("自动记录采样数量不符");
            jdbc.update("UPDATE perf_monitor_record SET ended_at=?,duration_ms=?,sample_count=?,saved_at=?,capture_state=?,stop_reason=?,progress_revision=? WHERE id=?",
                    p.endedAt(),p.durationMs(),p.totalCount(),Instant.now().toString(),p.state(),p.message(),p.revision(),p.id());
        });
    }

    public Summary latestAuto(){var found=jdbc.query("SELECT * FROM perf_monitor_record WHERE auto_saved=1 ORDER BY saved_at DESC,id LIMIT 1",this::summary);return found.isEmpty()?null:found.getFirst();}
    public long revision(String id){return jdbc.queryForObject("SELECT progress_revision FROM perf_monitor_record WHERE id=?",Long.class,id);}
    public Archive archive(String id){
        return exportSnapshot(id).archive();
    }
    public ExportSnapshot exportSnapshot(String id){
        return transaction.execute(status->{Summary r=get(id);var entries=jdbc.query("SELECT seq,sample_json FROM perf_monitor_record_sample WHERE record_id=? ORDER BY seq",(row,n)->{
            try{var node=json.readTree(row.getString(2));if(node==null||!node.isObject()||!node.path("tsMillis").isIntegralNumber())throw new IllegalStateException("监测样本损坏，未导出部分结果");return new PerfLiveSamples.Entry(row.getLong(1),json.treeToValue(node,PerfCollector.Sample.class));}
            catch(JsonProcessingException e){throw new SQLException("监测样本损坏",e);}
        },id);
        if(entries.size()!=r.sampleCount())throw new IllegalStateException("监测样本不完整");
        for(int i=0;i<entries.size();i++)if(entries.get(i).index()!=i+1L)throw new IllegalStateException("监测样本序号不连续");
        String session=jdbc.queryForObject("SELECT session_id FROM perf_monitor_record WHERE id=?",String.class,id);
        return new ExportSnapshot(r,new Archive(session,r.device(),r.packageName(),r.sampleIntervalMs(),r.startedAt(),r.endedAt(),r.durationMs(),List.copyOf(entries),threadEvidence(id)));
        });
    }

    void saveThreadEvidence(String id,com.fasterxml.jackson.databind.JsonNode event){
        jdbc.update("INSERT INTO perf_monitor_thread_event(record_id,payload) VALUES(?,?)",id,event.toString());
    }
    List<com.fasterxml.jackson.databind.JsonNode> threadEvidence(String id){
        return jdbc.query("SELECT payload FROM perf_monitor_thread_event WHERE record_id=? ORDER BY id",(r,n)->{
            try{return json.readTree(r.getString(1));}catch(JsonProcessingException e){throw new SQLException("线程证据损坏",e);}
        },id);
    }

    public Page list(int offset) {
        if (offset < 0) throw new IllegalArgumentException("记录页码无效");
        var records = jdbc.query("SELECT * FROM perf_monitor_record ORDER BY saved_at DESC,id LIMIT 50 OFFSET ?", this::summary, offset);
        Long total = jdbc.queryForObject("SELECT COUNT(*) FROM perf_monitor_record", Long.class);
        return new Page(records, total == null ? 0 : total, offset, 50);
    }

    public Detail detail(String id, int offset) {return transaction.execute(status -> readDetail(id,offset));}
    private Detail readDetail(String id,int offset){
        Summary record = get(id);
        if (offset < 0 || offset >= record.sampleCount()) throw new IllegalArgumentException("采样片段位置无效");
        var samples = jdbc.query("SELECT seq,sample_json FROM perf_monitor_record_sample WHERE record_id=? AND seq>? ORDER BY seq LIMIT ?", (result, row) -> {
            try {
                var node = json.readTree(result.getString("sample_json"));
                if (node == null || !node.isObject() || !node.path("tsMillis").isIntegralNumber())
                    throw new IllegalStateException("已保存监测记录采样损坏，未使用部分结果");
                return new PerfLiveSamples.Entry(result.getLong("seq"), json.treeToValue(node, PerfCollector.Sample.class));
            }
            catch (JsonProcessingException failure) { throw new SQLException("已保存监测记录格式损坏，未使用部分结果", failure); }
        }, id, offset, PAGE_SIZE);
        boolean sequential = true;
        for (int index = 0; index < samples.size(); index++) if (samples.get(index).index() != offset + index + 1L) sequential = false;
        if (!sequential || samples.size() != Math.min(PAGE_SIZE, record.sampleCount() - offset))
            throw new IllegalStateException("已保存监测记录采样不完整，请从完整备份恢复");
        return new Detail(record, new PerfLiveSamples.Snapshot("saved-" + id + "-" + offset,
                PerfLiveSamples.State.FINISHED, record.sampleIntervalMs(), PAGE_SIZE, record.sampleCount(),
                Math.max(0, record.sampleCount() - samples.size()), samples), offset);
    }

    public void delete(String id) {
        requireUuid(id, "记录标识无效");
        transaction.executeWithoutResult(status -> {
            if (jdbc.update("DELETE FROM perf_monitor_record WHERE id=?", id) == 0) throw missing();
        });
    }

    public Summary get(String id) {
        requireUuid(id, "记录标识无效");
        var records = jdbc.query("SELECT * FROM perf_monitor_record WHERE id=?", this::summary, id);
        if (records.isEmpty()) throw missing();
        return records.getFirst();
    }

    private Summary summary(ResultSet result, int row) throws SQLException {
        return new Summary(result.getString("id"), result.getString("game_name"), result.getString("note"),
                result.getString("device"), result.getString("package_name"), result.getLong("sample_interval_ms"),
                result.getString("started_at"), result.getString("ended_at"), result.getLong("duration_ms"),
                result.getLong("sample_count"), result.getString("saved_at"),result.getBoolean("auto_saved"),result.getString("capture_state"),result.getString("stop_reason"));
    }

    private static void requireUuid(String id, String message) {
        try { if (id != null && UUID.fromString(id).toString().equals(id)) return; }
        catch (IllegalArgumentException ignored) { }
        throw new IllegalArgumentException(message);
    }

    private static ResponseStatusException missing() { return new ResponseStatusException(HttpStatus.NOT_FOUND, "已保存的监测记录不存在或已删除"); }
}
