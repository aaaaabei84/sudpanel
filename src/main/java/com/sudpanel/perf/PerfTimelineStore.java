package com.sudpanel.perf;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

/** 每个 run、游戏独立的连续采样与原始事件。旧圈只使用其真实时刻。 */
@Repository
public class PerfTimelineStore {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private static final List<String> METRICS = List.of("cpu","pss","rss","java_heap","native_heap",
            "graphics","code_mem","private_other","system_mem","threads","net");

    public PerfTimelineStore(PerfRepository initialized, JdbcTemplate db, ObjectMapper json) {
        this.db = db;
        this.json = json;
        db.execute("""
            CREATE TABLE IF NOT EXISTS perf_timeline_point(
              id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, game_id INTEGER NOT NULL, segment TEXT NOT NULL,
              loop_no INTEGER NOT NULL, loop_id INTEGER, phase TEXT NOT NULL, at_ms INTEGER NOT NULL,
              period_ms INTEGER NOT NULL, pid INTEGER, birth INTEGER, cpu REAL, pss INTEGER, rss INTEGER,
              java_heap INTEGER, native_heap INTEGER, graphics INTEGER, code_mem INTEGER, private_other INTEGER,
              system_mem INTEGER, threads INTEGER, net INTEGER
            )""");
        db.execute("CREATE INDEX IF NOT EXISTS ix_timeline_range ON perf_timeline_point(run_id,game_id,at_ms)");
        db.execute("CREATE INDEX IF NOT EXISTS ix_timeline_loop_time ON perf_timeline_point(loop_id,at_ms) WHERE loop_id IS NOT NULL");
        db.execute("""
            CREATE TABLE IF NOT EXISTS perf_timeline_event(
              id INTEGER PRIMARY KEY,run_id INTEGER NOT NULL,game_id INTEGER NOT NULL,at_ms INTEGER NOT NULL,
              loop_no INTEGER NOT NULL,kind TEXT NOT NULL,message TEXT NOT NULL,detail TEXT
            )""");
        db.execute("CREATE INDEX IF NOT EXISTS ix_timeline_events ON perf_timeline_event(run_id,game_id,at_ms)");
        for (String parent : List.of("run", "game")) {
            db.execute("CREATE TRIGGER IF NOT EXISTS tr_timeline_delete_"+parent+" AFTER DELETE ON perf_"+parent
                    +" BEGIN DELETE FROM perf_timeline_point WHERE "+parent+"_id=OLD.id; DELETE FROM perf_timeline_event WHERE "
                    +parent+"_id=OLD.id; END");
        }
    }

    public void point(long run, long game, String segment, int loop, Long loopId, String phase,
                      long period, Integer pid, PerfCollector.Sample s) {
        var q = s.quality();
        Double cpu = s.cpuPercent()!=null && s.cpuCores()!=null && s.cpuCores()>0 ? s.cpuPercent()/s.cpuCores() : null;
        db.update("""
            INSERT INTO perf_timeline_point(run_id,game_id,segment,loop_no,loop_id,phase,at_ms,period_ms,
              pid,birth,cpu,pss,rss,java_heap,native_heap,graphics,code_mem,private_other,system_mem,threads,net)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """, run,game,segment,loop,loopId,phase,s.tsMillis(),period,pid,q==null?null:q.processStartTicks(),
                cpu,s.pssKb(),s.rssKb(),s.javaHeapKb(),s.nativeHeapKb(),s.graphicsKb(),s.codeKb(),
                s.privateOtherKb(),s.systemKb(),s.threadCount(),s.netConnections());
    }

    public void event(long run,long game,long at,int loop,String kind,String message,Object detail) {
        try {
            String payload = detail==null ? null : json.writeValueAsString(detail);
            db.update("INSERT INTO perf_timeline_event(run_id,game_id,at_ms,loop_no,kind,message,detail) VALUES(?,?,?,?,?,?,?)",
                    run,game,at,loop,kind,message,payload);
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) { throw new IllegalArgumentException("线程证据不可序列化",e); }
    }

    private static final String SOURCE = """
        WITH points AS (
          SELECT at_ms,phase,segment,period_ms,birth,pid,cpu,pss,rss,java_heap,native_heap,graphics,code_mem,
                 private_other,system_mem,threads,net FROM perf_timeline_point WHERE run_id=? AND game_id=?
          UNION ALL
          SELECT CAST(round((julianday(s.ts)-2440587.5)*86400000) AS INTEGER),'历史局内','old-'||l.id,0,NULL,NULL,
                 CASE WHEN s.cpu_cores>0 THEN s.cpu_percent*1.0/s.cpu_cores END,s.pss_kb,s.rss_kb,s.java_heap_kb,
                 s.native_heap_kb,s.graphics_kb,s.code_kb,s.private_other_kb,s.system_kb,s.thread_count,s.net_conn
          FROM perf_loop l JOIN perf_sample s ON l.id=s.loop_id WHERE l.run_id=? AND l.game_id=?
            AND julianday(s.ts) IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM perf_timeline_point p WHERE p.loop_id=l.id AND p.phase='局内'
              AND p.at_ms=CAST(round((julianday(s.ts)-2440587.5)*86400000) AS INTEGER))
        )
        """;

    public void csv(long run,long game,java.io.OutputStream output) throws java.io.IOException {
        var writer=new java.io.BufferedWriter(new java.io.OutputStreamWriter(output,java.nio.charset.StandardCharsets.UTF_8));
        String columns="at_ms,phase,cpu,pss,rss,java_heap,native_heap,graphics,code_mem,private_other,system_mem,threads,net";
        writer.write("\ufeffepoch_ms,阶段,CPU整机百分比,PSS_KiB,RSS_KiB,Java_KiB,Native_KiB,图形_KiB,代码_KiB,私有其它_KiB,系统_KiB,线程数,连接数\r\n");
        db.query(SOURCE+"SELECT "+columns+" FROM points ORDER BY at_ms",(org.springframework.jdbc.core.RowCallbackHandler) row->{
            try {
                for(int i=1;i<=13;i++) {
                    if(i>1)writer.write(',');
                    String v=row.getString(i);
                    if(v!=null)writer.write("\""+v.replace("\"","\"\"")+"\"");
                }
                writer.write("\r\n");
            } catch(java.io.IOException e){throw new java.io.UncheckedIOException(e);}
        },run,game,run,game);
        writer.flush();
    }

    public Map<String,Object> view(long run,long game,Long from,Long until,boolean raw) {
        if ((from==null)!=(until==null) || from!=null && (from<0 || until<=from || until-from>31L*86400000)
                || raw && (from==null || until-from>60000))
            throw new IllegalArgumentException("请选择有效范围，原始采样每次查看一分钟");
        var args = new ArrayList<Object>(List.of(run,game,run,game));
        var range = db.queryForMap(SOURCE+"SELECT min(at_ms) firstMs,max(at_ms) lastMs FROM points",args.toArray());
        String where = "";
        if (from!=null) {where=" WHERE at_ms>=? AND at_ms<?"; args.add(from);args.add(until);}
        String metrics = String.join(",",METRICS.stream().map(k -> raw ? k
                : "avg("+k+") "+k+",max("+k+") "+k+"_peak").toList());
        String select = raw ? "SELECT at_ms t,phase,segment,pid,birth,period_ms period,1 count,"+metrics+" FROM points"+where+" ORDER BY at_ms"
                : "SELECT (at_ms/60000)*60000 t,group_concat(DISTINCT phase) phase,count(*) count,"
                +"min(at_ms) first,max(at_ms) last,"+metrics+" FROM points"+where+" GROUP BY t ORDER BY t";
        var rows=db.queryForList(SOURCE+select,args.toArray());
        var eventArgs=new ArrayList<Object>(List.of(run,game));
        String eventRange="";
        if(from!=null){eventRange=" AND at_ms>=? AND at_ms<?";eventArgs.add(from);eventArgs.add(until);}
        var events=db.queryForList("SELECT at_ms t,loop_no loop,kind,message,detail FROM perf_timeline_event WHERE run_id=? AND game_id=?"
                +eventRange+" ORDER BY at_ms,id",eventArgs.toArray());
        return Map.of("range",range,"points",rows,"events",events);
    }
}
