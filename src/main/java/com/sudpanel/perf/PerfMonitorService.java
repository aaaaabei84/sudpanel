package com.sudpanel.perf;

import com.sudpanel.adb.AdbClient;
import jakarta.annotation.PreDestroy;
import java.time.Instant;
import java.util.List;
import java.util.ArrayList;
import java.util.Map;
import java.util.Objects;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

/** 用户显式开关的只读监测；增量自动保存，恢复数据不自动操作手机。 */
@Service
public class PerfMonitorService {
    private static final Pattern PACKAGE = Pattern.compile("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+");
    private static final long DEFAULT_INTERVAL = 250;
    /** 4Hz下约8小时20分，覆盖一个工作班次；达到上限停止，绝不悄悄丢旧点。 */
    public static final int RECORD_CAPACITY = 120_000;
    private static final org.slf4j.Logger log=org.slf4j.LoggerFactory.getLogger(PerfMonitorService.class);
    @org.springframework.beans.factory.annotation.Autowired
    private com.sudpanel.config.AppProperties diagnosticSettings;
    private final com.fasterxml.jackson.databind.ObjectMapper json=new com.fasterxml.jackson.databind.ObjectMapper();
    private String recoveryWarning="";
    private final AdbClient adb;
    private final PerfMonitorCollector collector;
    private final CalibrationService calibration;
    private final PerfMonitorRecords records;
    private final int recordCapacity;
    private Session current;
    private boolean owner;
    private boolean closed;

    public enum Status { IDLE, STARTING, RUNNING, WAIT_DEVICE, WAIT_APP, STOPPING, STOPPED, ERROR }
    public record Snapshot(String sessionId, Status status, String device, String packageName, Integer pid,
                           long sampleIntervalMs, String startedAt, String updatedAt, String message,
                           PerfLiveSamples.Snapshot liveSampling, String recordStartedAt,
                           long recordDurationMs, int recordSampleCount, int recordCapacity,
                           String autoRecordId,int persistedSampleCount,String lastSavedAt,boolean recovered,int threadEvidenceCount) {}
    public record Options(String defaultPackage, List<String> packages) {}

    private static final class Session {
        final String id;
        String autoRecordId;
        int persistedCount;
        long checkpointRevision,lastCheckpointNanos;
        String checkpointState,lastSavedAt;
        boolean recovered;
        final String device, packageName;
        final long interval;
        final String startedAt;
        final PerfLiveSamples live = new PerfLiveSamples();
        final ArrayList<PerfLiveSamples.Entry> recorded = new ArrayList<>();
        String recordStartedAt, recordEndedAt;
        long recordStartNanos = System.nanoTime(), recordDurationMs, recordGeneration;
        Long recordPreviousOffset;
        Status status = Status.STARTING;
        String updatedAt, message = "正在连接设备并查找目标应用";
        Integer pid;
        Long ticks, previousOffset;
        long streamStart;
        boolean newStream = true;
        volatile boolean stop;
        Thread thread;
        PerfMonitorCollector.Reader reader;
        PerfHotThreads hot;
        List<com.fasterxml.jackson.databind.JsonNode> events=new java.util.concurrent.CopyOnWriteArrayList<>();
        Session(String device, String packageName, long interval) {
            this(UUID.randomUUID().toString(),UUID.randomUUID().toString(),device,packageName,interval,Instant.now().toString());
        }
        Session(String id,String recordId,String device,String pkg,long interval,String started){
            this.id=id;this.autoRecordId=recordId;this.device=device;this.packageName=pkg;this.interval=interval;this.startedAt=started;this.recordStartedAt=started;this.updatedAt=started;
        }
    }

    @org.springframework.beans.factory.annotation.Autowired
    public PerfMonitorService(AdbClient adb, PerfMonitorCollector collector, CalibrationService calibration, PerfMonitorRecords records) {
        this(adb, collector, calibration, records, RECORD_CAPACITY);
    }

    PerfMonitorService(AdbClient adb, PerfMonitorCollector collector, CalibrationService calibration, PerfMonitorRecords records, int recordCapacity) {
        this.adb = adb; this.collector = collector; this.calibration = calibration;
        this.records = records; this.recordCapacity = recordCapacity;
        restoreCheckpoint();
    }

    private void restoreCheckpoint(){
        try{
            var record=records.latestAuto();if(record==null)return;
            var archive=records.archive(record.id());
            if(archive.samples().size()>recordCapacity)throw new IllegalStateException("自动记录超过本版容量，请从历史导出");
            Session session=new Session(archive.sessionId(),record.id(),archive.device(),archive.packageName(),archive.sampleIntervalMs(),archive.startedAt());
            session.events.addAll(archive.threadEvidence());session.recorded.addAll(archive.samples());session.persistedCount=archive.samples().size();session.recordDurationMs=archive.durationMs();session.recordEndedAt=archive.endedAt();session.lastSavedAt=record.savedAt();session.checkpointRevision=records.revision(record.id());
            boolean interrupted=List.of("STARTING","RUNNING","WAIT_DEVICE","WAIT_APP","STOPPING").contains(record.captureState());
            session.status=Status.STOPPED;session.recovered=true;session.message=(interrupted?"上次采样未正常结束；":"")+"已恢复自动保存的 "+session.persistedCount+" 点，可导出或继续监测；未自动操作手机";
            session.live.begin(session.interval);session.live.startSampling();for(var e:archive.samples())session.live.append(e.sample());session.live.finish();current=session;
            if(interrupted)checkpoint(session,true); // 已正常收尾的历史保留原结束原因和保存时刻。
        }catch(RuntimeException error){recoveryWarning="自动记录恢复失败："+error.getMessage()+"。已有历史保留，请查看记录或恢复完整备份";log.error("实时监测恢复失败，未覆盖历史",error);}
    }

    public synchronized boolean hasExecutionOwner() { return owner; }

    public synchronized Snapshot snapshot() {
        if (current == null) return new Snapshot(null, Status.IDLE, null, null, null,
                DEFAULT_INTERVAL, null, null, recoveryWarning.isBlank()?"选择设备和应用后开始实时监测":recoveryWarning, null, null, 0, 0, recordCapacity,null,0,null,false,0);
        return snapshot(current);
    }

    private Snapshot snapshot(Session session) {
        return new Snapshot(session.id, session.status, session.device, session.packageName, session.pid,
                session.interval, session.startedAt, session.updatedAt, session.message, session.live.snapshot(),
                session.recordStartedAt, recordDuration(session), session.recorded.size(), recordCapacity,session.autoRecordId,session.persistedCount,session.lastSavedAt,session.recovered,session.events.size());
    }

    private void attachDiagnostics(Session session){
        if(diagnosticSettings==null)return;
        String recordId=session.autoRecordId;
        var destination=session.events;
        session.hot=new PerfHotThreads(adb,session.device,diagnosticSettings.perfCpuThreshold(),session.interval,"monitor-"+recordId,
                proof->{var node=json.<com.fasterxml.jackson.databind.JsonNode>valueToTree(proof);
                    records.saveThreadEvidence(recordId,node);destination.add(node);});
    }
    private static void endDiagnostics(Session session){
        if(session.hot!=null){session.hot.close();session.hot=null;}
    }

    private long recordDuration(Session session) {
        return session.recordEndedAt == null ? Math.max(0, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - session.recordStartNanos)) : session.recordDurationMs;
    }

    /** 清空开始新片段，旧片段正常收尾并留在历史；不改变采样执行权。 */
    public synchronized Snapshot clear(String sessionId) {
        Session session = requireSession(sessionId);
        if (session.status == Status.STOPPING) throw new ResponseStatusException(HttpStatus.CONFLICT, "请等待停止收尾完成后再清空");
        endDiagnostics(session);
        checkpoint(session,true,"STOPPED","已清空实时图，旧片段完整保留在历史记录");
        String nextId=UUID.randomUUID().toString(),nextStart=Instant.now().toString();
        records.openAuto(nextId,session.id,session.device,session.packageName,session.interval,nextStart);
        ++session.recordGeneration;
        session.autoRecordId=nextId;session.persistedCount=0;session.checkpointRevision=0;session.lastCheckpointNanos=0;session.checkpointState=null;session.lastSavedAt=nextStart;session.recovered=false;
        session.events=new java.util.concurrent.CopyOnWriteArrayList<>();if(owner)attachDiagnostics(session);
        session.recorded.clear(); session.recordPreviousOffset = null;
        session.recordStartNanos = System.nanoTime(); session.recordStartedAt = nextStart;
        session.recordDurationMs = 0;
        session.recordEndedAt = owner ? null : session.recordStartedAt;
        session.live.begin(session.interval);
        session.streamStart = session.recordStartNanos; session.previousOffset = null;
        if (owner && session.pid != null && !session.newStream) session.live.startSampling();
        else if (!owner) session.live.finish();
        return snapshot(session);
    }

    public PerfMonitorRecords.Summary save(String sessionId, String gameName, String note, String saveKey) {
        PerfMonitorRecords.Archive archive;
        synchronized (this) {
            Session session = requireSession(sessionId);
            archive = new PerfMonitorRecords.Archive(session.id, session.device, session.packageName, session.interval,
                    session.recordStartedAt, session.recordEndedAt == null ? Instant.now().toString() : session.recordEndedAt,
                    recordDuration(session), List.copyOf(session.recorded),List.copyOf(session.events));
        }
        // SQLite事务和JSON序列化均在采样锁外；保存中后台可继续采集。
        return records.save(archive, gameName, note, saveKey);
    }

    public PerfMonitorRecords.Page records(int offset) { return records.list(offset); }
    public PerfMonitorRecords.Detail record(String id, int offset) { return records.detail(id, offset); }
    public synchronized void deleteRecord(String id) {
        if(current!=null&&id.equals(current.autoRecordId)&&owner)throw new ResponseStatusException(HttpStatus.CONFLICT,"正在采集的自动记录不能删除，请先停止");
        records.delete(id);if(current!=null&&id.equals(current.autoRecordId))current=null;
    }
    public synchronized PerfMonitorRecords.Archive currentArchive(String sessionId){Session s=requireSession(sessionId);return new PerfMonitorRecords.Archive(s.id,s.device,s.packageName,s.interval,s.recordStartedAt,s.recordEndedAt==null?Instant.now().toString():s.recordEndedAt,recordDuration(s),List.copyOf(s.recorded),List.copyOf(s.events));}
    public PerfMonitorRecords.ExportSnapshot savedExport(String id){return records.exportSnapshot(id);}


    private Session requireSession(String sessionId) {
        if (current == null || !Objects.equals(current.id, sessionId))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "监测会话已变化，请重新读取当前记录");
        return current;
    }

    public Snapshot start(String device, String packageName, Long sampleIntervalMs) {
        if (device == null || device.isBlank() || device.length() > 256)
            throw new IllegalArgumentException("请选择在线设备");
        String target = packageName == null ? "" : packageName.trim();
        requirePackage(target);
        long interval = sampleIntervalMs == null ? DEFAULT_INTERVAL : sampleIntervalMs;
        if (!List.of(250L, 1000L, 2000L, 5000L).contains(interval))
            throw new IllegalArgumentException("采样间隔只支持250毫秒（每秒4次）、1秒、2秒或5秒");
        synchronized (this) {
            requireOpen();
            if (owner) return repeatedOrConflict(device, target, interval);
        }
        requireOnline(device);
        synchronized (this) {
            requireOpen();
            if (owner) return repeatedOrConflict(device, target, interval);
            if(current!=null)checkpoint(current,true);
            Session session = new Session(device, target, interval);
            records.openAuto(session.autoRecordId,session.id,device,target,interval,session.recordStartedAt);
            session.lastSavedAt=session.recordStartedAt;
            attachDiagnostics(session);current = session;
            log.info("实时监测开始 session={} intervalMs={}",session.id,interval);
            owner = true;
            // 不用Future.cancel：尚未入场的worker也必须执行finally释放执行权。
            session.thread = Thread.ofPlatform().daemon(true).name("sudpanel-monitor-" + session.id).unstarted(() -> run(session));
            try { session.thread.start(); }
            catch (RuntimeException failure) {
                owner = false; session.status = Status.ERROR;
                session.message = "无法启动采样线程，请重试";
                session.recordDurationMs=recordDuration(session);session.recordEndedAt=Instant.now().toString();
                checkpoint(session,true);
                throw failure;
            }
            return snapshot(session);
        }
    }

    public Snapshot resume(String sessionId){
        Session session;
        synchronized(this){requireOpen();session=requireSession(sessionId);if(owner)return repeatedOrConflict(session.device,session.packageName,session.interval);if(session.recorded.size()>=recordCapacity)throw new IllegalArgumentException("当前记录已达容量上限，请开始新记录；旧数据已自动保存");}
        requireOnline(session.device);
        synchronized(this){requireOpen();if(current!=session)throw new ResponseStatusException(HttpStatus.CONFLICT,"监测会话已变化");if(owner)return repeatedOrConflict(session.device,session.packageName,session.interval);
            checkpoint(session,true);
            long span=Math.max(session.recordDurationMs,java.time.Duration.between(Instant.parse(session.recordStartedAt),Instant.now()).toMillis());
            session.recordStartNanos=System.nanoTime()-TimeUnit.MILLISECONDS.toNanos(span);session.recordEndedAt=null;session.recordPreviousOffset=null;session.previousOffset=null;session.newStream=true;session.pid=null;session.ticks=null;session.stop=false;session.recovered=false;session.reader=null;session.status=Status.STARTING;session.message="继续监测，暂停期间保留时间缺口";owner=true;
            attachDiagnostics(session);
            session.thread=Thread.ofPlatform().daemon(true).name("sudpanel-monitor-"+session.id).unstarted(()->run(session));
            try{session.thread.start();}catch(RuntimeException e){owner=false;session.status=Status.ERROR;session.message="无法继续采样，请重试";session.recordDurationMs=recordDuration(session);session.recordEndedAt=Instant.now().toString();checkpoint(session,true);throw e;}
            return snapshot(session);
        }
    }

    private void checkpoint(Session session,boolean force){
        checkpoint(session,force,null,null);
    }

    private void checkpoint(Session session,boolean force,String state,String message){
        PerfMonitorRecords.AutoProgress progress;long generation;
        synchronized(this){
            long now=System.nanoTime();if(!force&&(now-session.lastCheckpointNanos<TimeUnit.SECONDS.toNanos(1)||session.persistedCount==session.recorded.size()&&session.status.name().equals(session.checkpointState)))return;
            generation=session.recordGeneration;
            progress=new PerfMonitorRecords.AutoProgress(session.autoRecordId,++session.checkpointRevision,session.persistedCount,session.recorded.size(),List.copyOf(session.recorded.subList(session.persistedCount,session.recorded.size())),session.recordEndedAt==null?Instant.now().toString():session.recordEndedAt,recordDuration(session),state==null?session.status.name():state,message==null?session.message:message);
        }
        records.checkpoint(progress);
        synchronized(this){if(session.recordGeneration==generation&&session.autoRecordId.equals(progress.id())){session.persistedCount=Math.max(session.persistedCount,progress.totalCount());session.lastCheckpointNanos=System.nanoTime();session.lastSavedAt=Instant.now().toString();session.checkpointState=progress.state();}}
    }

    private Snapshot repeatedOrConflict(String device, String target, long interval) {
        if (!current.stop && Objects.equals(current.device, device)
                && Objects.equals(current.packageName, target) && current.interval == interval) return snapshot(current);
        throw new ResponseStatusException(HttpStatus.CONFLICT,
                current.stop ? "监测正在停止，请等待采样收尾完成" : "已有实时监测，请先停止当前会话");
    }

    public synchronized Snapshot stop(String sessionId) {
        if (current == null || !Objects.equals(current.id, sessionId))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "监测会话已变化，未停止新的会话");
        if (!owner) return snapshot(current);
        log.info("实时监测收到停止请求 session={} points={}",current.id,current.recorded.size());
        requestStop(current);
        return snapshot(current);
    }

    private void requestStop(Session session) {
        session.stop = true;
        session.status = Status.STOPPING;
        session.message = "正在停止，等待当前采样回收";
        session.updatedAt = Instant.now().toString();
        session.live.finish();
        // Thread在start锁内登记并启动；即便还未入业务，它也会进入run的finally。
        session.thread.interrupt();
    }

    public Options options(String device) {
        String defaultPackage;
        try { defaultPackage = calibration.pkg(); }
        catch (RuntimeException absent) { defaultPackage = ""; }
        if (!validPackage(defaultPackage)) defaultPackage = "";
        if (device == null || device.isBlank()) return new Options(defaultPackage, List.of());
        requireOnline(device);
        var result = adb.shell(device, "pm list packages -3", 10);
        if (result == null || !result.ok() || result.out() == null || result.out().length() > 1_048_576)
            throw new IllegalStateException("无法完整读取设备应用列表，请检查连接后重试");
        var packages = new TreeSet<String>();
        var lines = result.out().lines().filter(line -> !line.isBlank()).toList();
        if (lines.size() > 5000) throw new IllegalStateException("应用列表过长，未使用部分结果");
        for (String line : lines) {
            String name = line.trim();
            if (!name.startsWith("package:") || !validPackage(name.substring(8)))
                throw new IllegalStateException("应用列表格式无法识别，未使用部分结果");
            packages.add(name.substring(8));
        }
        return new Options(defaultPackage, List.copyOf(packages));
    }

    private void requireOnline(String device) {
        if (device == null || device.isBlank() || adb.devices().stream()
                .noneMatch(candidate -> device.equals(candidate.serial()) && "device".equals(candidate.status())))
            throw new IllegalArgumentException("设备不在线，请重新选择已授权的在线设备");
    }

    private static boolean validPackage(String value) {
        return value != null && value.length() <= 255 && PACKAGE.matcher(value).matches();
    }

    private static void requirePackage(String value) {
        if (!validPackage(value)) throw new IllegalArgumentException("应用包名无效，请选择或填写点分ASCII包名");
    }

    private void requireOpen() {
        if (closed) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "应用正在退出，无法启动实时监测");
    }

    private void run(Session session) {
        long intervalNanos=TimeUnit.MILLISECONDS.toNanos(session.interval);
        try{
            while(!session.stop){
                long started=System.nanoTime();
                try{
                    if(session.reader==null)session.reader=collector.open(session.device,session.packageName);
                    collect(session);
                }catch(RuntimeException failure){
                    session.reader=null;waitFor(session,Status.WAIT_DEVICE,"采样异常，保留数据并自动重连："+Objects.toString(failure.getMessage(),failure.getClass().getSimpleName()));
                    log.warn("实时监测可恢复采样错误 session={}",session.id,failure);
                }
                try{checkpoint(session,false);}catch(RuntimeException failure){
                    synchronized(this){session.status=Status.ERROR;session.message="自动保存失败，已暂停采样；内存中的数据仍可立即导出或手动保存："+failure.getMessage();}
                    log.error("实时监测自动保存失败 session={}",session.id,failure);break;
                }
                long target=(session.status==Status.WAIT_APP||session.status==Status.WAIT_DEVICE)?Math.max(intervalNanos,TimeUnit.SECONDS.toNanos(1)):intervalNanos;
                long remaining=target-(System.nanoTime()-started);
                try{if(!session.stop&&remaining>0)TimeUnit.NANOSECONDS.sleep(remaining);}
                catch(InterruptedException interrupted){if(session.stop)break;session.reader=null;waitFor(session,Status.WAIT_DEVICE,"采样被中断，保留当前记录并重新连接");log.warn("实时监测非停止中断，准备恢复 session={}",session.id);}
            }
        }finally{
            // 用户停止导致的线程中断不能阻止最后一批数据正常落盘。
            boolean interrupted=Thread.interrupted();endDiagnostics(session);
            synchronized(this){session.live.finish();session.recordDurationMs=recordDuration(session);session.recordEndedAt=Instant.now().toString();
                if(session.stop){session.status=Status.STOPPED;session.message=session.recorded.size()>=recordCapacity?"已达到"+recordCapacity+"点上限并自动保存，请开始新记录继续监测":"监测已停止，完整记录已自动保存";}
                else if(session.status!=Status.ERROR){session.status=Status.ERROR;session.message="采样意外结束，已保留现有数据；可导出或继续监测";}
                session.updatedAt=Instant.now().toString();}
            try{checkpoint(session,true);}catch(RuntimeException failure){synchronized(this){session.status=Status.ERROR;session.message="自动保存未完成；请立即导出当前数据或手动保存："+failure.getMessage();}log.error("实时监测最终保存失败 session={}",session.id,failure);}
            finally{synchronized(this){if(current==session)owner=false;}if(interrupted)Thread.currentThread().interrupt();}
            log.info("实时监测收尾 session={} status={} points={} persisted={}",session.id,session.status,session.recorded.size(),session.persistedCount);
        }
    }

    private void collect(Session session) {
        long sampleStart = System.nanoTime();
        long generation;
        synchronized (this) { generation = session.recordGeneration; }
        PerfMonitorCollector.Reading reading;
        try { reading = session.reader.read(); }
        catch (RuntimeException failed) {
            String state;
            try { state = adb.getState(session.device); } catch (RuntimeException disconnected) { state = "unreachable"; }
            waitFor(session, "device".equals(state) ? Status.WAIT_APP : Status.WAIT_DEVICE,
                    "device".equals(state) ? "等待目标应用恢复可读采样" : "等待设备重新连接；旧图保留，恢复后建立新数据流");
            if(!session.stop&&Thread.interrupted())session.reader=null;
            return;
        }
        Integer pid = reading.pid();
        if (session.stop) return;
        if (pid == null || pid < 1) {
            waitFor(session, Status.WAIT_APP, "目标应用未运行或暂时无法读取，请手动打开应用");
            return;
        }
        synchronized (this) {
            if (session.stop || generation != session.recordGeneration) return;
            if (session.newStream || !pid.equals(session.pid)) beginStream(session, pid, sampleStart);
            session.status = Status.RUNNING;
            session.message = "正在只读采样，不会操作游戏";
            session.updatedAt = Instant.now().toString();
        }
        var sample = reading.sample();
        if (sample == null) sample = new PerfCollector.Sample(System.currentTimeMillis(), null, null, null,
                null, null, null, null, null, null, null, null, null, null,
                new PerfCollector.Quality(1, pid, null, null, null, null, Map.of()));
        var quality = sample.quality();
        boolean changedDuringRead = quality != null && (quality.pid() != null && !pid.equals(quality.pid())
                || quality.sources() != null && quality.sources().values().stream()
                .anyMatch(source -> source != null && "CHANGED".equals(source.status())));
        synchronized (this) {
            if (session.stop || generation != session.recordGeneration) return;
            if (changedDuringRead) {
                waitFor(session, Status.WAIT_APP, "采样期间进程已变化，丢弃混合帧并等待下一完整采样");
                return;
            }
            Long ticks = quality == null ? null : quality.processStartTicks();
            if (ticks != null && session.ticks != null && !ticks.equals(session.ticks))
                beginStream(session, pid, sampleStart);
            if (ticks != null) session.ticks = ticks;
            long offset = Math.max(0, TimeUnit.NANOSECONDS.toMillis(sampleStart - session.streamStart));
            sample = sample.timed(offset, session.previousOffset == null ? null : offset - session.previousOffset);
            session.live.append(sample);
            long recordOffset = Math.max(0, TimeUnit.NANOSECONDS.toMillis(sampleStart - session.recordStartNanos));
            var recordedSample = sample.timed(recordOffset, session.recordPreviousOffset == null ? null : recordOffset - session.recordPreviousOffset);
            session.recorded.add(new PerfLiveSamples.Entry(session.recorded.size() + 1L, recordedSample));
            if(session.hot!=null)session.hot.observe(recordedSample,0,"独立实时监测");
            session.recordPreviousOffset = recordOffset;
            if (session.recorded.size() >= recordCapacity) { session.stop = true; session.status = Status.STOPPING; session.live.finish(); }
            session.previousOffset = offset;
            session.updatedAt = Instant.now().toString();
        }
    }

    private void beginStream(Session session, int pid, long now) {
        session.live.begin(session.interval);
        session.live.startSampling();
        session.pid = pid; session.ticks = null; session.streamStart = now;
        session.previousOffset = null; session.newStream = false;
    }

    private synchronized void waitFor(Session session, Status status, String message) {
        if (session.stop) return;
        if(session.hot!=null)session.hot.reset();
        session.status = status; session.message = message; session.pid = null;
        session.newStream = true; session.live.finish(); session.updatedAt = Instant.now().toString();
    }

    @PreDestroy
    public void close() {
        Thread thread;
        synchronized (this) {
            closed = true;
            if (!owner) return;
            requestStop(current);
            thread = current.thread;
        }
        if (thread != Thread.currentThread()) {
            try { thread.join(10_000); }
            catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
        }
    }
}
