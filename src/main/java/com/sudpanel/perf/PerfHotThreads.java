package com.sudpanel.perf;

import com.sudpanel.adb.AdbClient;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.slf4j.LoggerFactory;

/** 一条游戏时间线拥有一个触发器；只有持续超限后才扫描线程。 */
final class PerfHotThreads implements AutoCloseable {
    record Key(long tid,long birth) {}
    record Stat(Key key,String name,long ticks) {}
    record Frame(long processTicks, Map<Key,Stat> threads) {}
    record Row(long tid,String name,long ticks,Double processSharePct) {}
    record Evidence(int loop,long highSince,long captureFrom,long captureUntil,int pid,String phase,double threshold,
                    int frames,int intervals,String source,String status,List<Row> top,String notice) {}
    private final AdbClient adb;
    private final String serial;
    private final double threshold;
    private final java.util.function.Consumer<Evidence> sink;
    private final String label;
    private final long normalInterval;
    private long highSince=-1, highAt, previous=-1, birth=-1;
    private int pid=-1;
    private boolean notified;
    private volatile boolean closing;
    private Thread worker;

    PerfHotThreads(AdbClient adb,String serial,double threshold,long normalInterval,PerfTimelineStore store,long run,long game) {
        this(adb,serial,threshold,normalInterval,"run-"+run,proof->store.event(run,game,proof.captureFrom(),
                proof.loop(),"HOT_CPU","持续超限的线程证据",proof));
    }
    PerfHotThreads(AdbClient adb,String serial,double threshold,long normalInterval,String label,java.util.function.Consumer<Evidence> sink){
        this.adb=adb;this.serial=serial;this.threshold=threshold;this.normalInterval=normalInterval;
        this.label=label;this.sink=sink;
    }

    synchronized void reset() { highSince=-1;previous=-1;notified=false; }
    synchronized void observe(PerfCollector.Sample sample,int loop,String phase) {
        var q=sample.quality();
        if (closing || q==null || q.pid()==null || sample.cpuCores()==null
                || sample.cpuCores()<1 || sample.cpuPercent()==null || !Double.isFinite(sample.cpuPercent())) {reset();return;}
        var cpuSource=q.sources()==null?null:q.sources().get("cpu");
        if(cpuSource!=null && (!"OK".equals(cpuSource.status()) || "TOP_ONE_FRAME_FALLBACK".equals(cpuSource.source()))) {reset();return;}
        long now=System.nanoTime()/1_000_000L;
        long actualBirth=q.processStartTicks()==null?-1:q.processStartTicks();
        if(q.pid()!=pid || actualBirth!=birth || previous<0 || now-previous>normalInterval+Math.max(100,normalInterval/2)) reset();
        previous=now;pid=q.pid();birth=actualBirth;
        if(sample.cpuPercent()/sample.cpuCores()<=threshold) {highSince=-1;notified=false;return;}
        if(highSince<0){highSince=now;highAt=sample.tsMillis();}
        if(now-highSince<30_000 || notified || worker!=null && worker.isAlive())return;
        notified=true;
        final int target=pid; final long start=highAt, identity=birth;
        worker=new Thread(()->capture(target,identity,start,loop,phase),"perf-hot-threads-"+label);
        worker.start();
    }

    static Stat stat(String line) {
        int left=line.indexOf('('),right=line.lastIndexOf(')');
        if(left<1 || right<=left)throw new IllegalArgumentException("stat 格式未知");
        String[] fields=line.substring(right+1).trim().split("\\s+");
        return new Stat(new Key(Long.parseLong(line.substring(0,left).trim()),Long.parseLong(fields[19])),
                line.substring(left+1,right),Math.addExact(Long.parseLong(fields[11]),Long.parseLong(fields[12])));
    }

    static Frame parse(String output,int expectedPid,long birth) {
        var lines=output.lines().toList();
        if(lines.size()<3 || !lines.get(0).startsWith("P ") || !lines.getLast().startsWith("E "))
            throw new IllegalStateException("进程或线程不可读");
        Stat before=stat(lines.get(0).substring(2)), after=stat(lines.getLast().substring(2));
        if(!before.key().equals(new Key(expectedPid,birth)) || !before.key().equals(after.key()))
            throw new IllegalStateException("取证期间进程身份变化");
        var values=new HashMap<Key,Stat>();
        for(int i=1;i<lines.size()-1;i++){
            var value=stat(lines.get(i));values.put(value.key(),value);
        }
        return new Frame(after.ticks(),values);
    }

    private Frame read(int target,long identity) {
        String base="/proc/"+target;
        String command="p=$(cat "+base+"/stat) || exit 1; echo \"P $p\"; cat "+base+
                "/task/*/stat 2>/dev/null || exit 45; p=$(cat "+base+"/stat) || exit 1; echo \"E $p\"";
        var result=adb.shell(serial,command,4);
        if(result==null || !result.ok() || result.out().length()>2_000_000)throw new IllegalStateException("线程列表不可完整读取");
        return parse(result.out(),target,identity);
    }

    private void capture(int target,long identity,long since,int loop,String phase) {
        long at=System.currentTimeMillis(),start=System.nanoTime(),until=start+TimeUnit.SECONDS.toNanos(30);
        if(identity<0){
            sink.accept(new Evidence(loop,since,at,at,target,phase,threshold,0,0,"PROC_THREAD_STAT_DELTA","UNAVAILABLE",
                    List.of(),"进程启动标识不可读，无法绑定线程证据"));return;
        }
        Frame prev=null;long processTicks=0;int frames=0,intervals=0;
        Map<Key,Long> totals=new HashMap<>();Map<Key,String> names=new HashMap<>();
        String notice="";
        try {
            for(int i=0;i<=15 && !closing;i++){
                long delay=start+TimeUnit.SECONDS.toNanos(2L*i)-System.nanoTime();
                if(delay>0)TimeUnit.NANOSECONDS.sleep(delay);
                if(closing)break;
                Frame cur=read(target,identity);frames++;
                if(prev!=null){
                    long delta=cur.processTicks()-prev.processTicks();
                    if(delta<0)throw new IllegalStateException("进程计数倒退");
                    processTicks+=delta;intervals++;
                    for(var t:cur.threads().values()){
                        Stat old=prev.threads().get(t.key());
                        if(old==null || t.ticks()<old.ticks())continue;
                        totals.merge(t.key(),t.ticks()-old.ticks(),Long::sum);names.put(t.key(),t.name());
                    }
                }
                prev=cur;
                if(System.nanoTime()>=until)break;
            }
        } catch(InterruptedException e){notice="游戏采集收尾，保留已读区间";}
          catch(RuntimeException e){notice=Objects.toString(e.getMessage(),"线程读取失败");}
        final long denominator=processTicks;
        List<Row> rows=totals.entrySet().stream().filter(e->e.getValue()>0)
                .sorted(Map.Entry.<Key,Long>comparingByValue().reversed().thenComparingLong(e->e.getKey().tid()))
                .limit(5).map(e->new Row(e.getKey().tid(),names.get(e.getKey()),e.getValue(),
                        denominator>0?100.0*e.getValue()/denominator:null)).toList();
        String status=intervals==0?"UNAVAILABLE":notice.isEmpty() && frames==16 && System.nanoTime()>=until?"CAPTURED":"PARTIAL";
        var proof=new Evidence(loop,since,at,System.currentTimeMillis(),target,phase,threshold,frames,intervals,"PROC_THREAD_STAT_DELTA",status,rows,notice);
        try {sink.accept(proof);}
        catch(RuntimeException e){LoggerFactory.getLogger(getClass()).error("线程证据保存失败 scope={}",label,e);}
    }

    @Override public void close() {
        Thread active;
        synchronized(this){closing=true;active=worker;if(active!=null)active.interrupt();}
        join(active);
    }
    static void join(Thread thread) {
        if(thread==null || thread==Thread.currentThread())return;
        boolean interrupted=false;
        while(thread.isAlive()){
            try{thread.join();}catch(InterruptedException e){interrupted=true;}
        }
        if(interrupted)Thread.currentThread().interrupt();
    }
}
