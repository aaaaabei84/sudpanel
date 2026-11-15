package com.sudpanel.perf;

import com.sudpanel.adb.AdbClient;
import java.util.*;
import org.springframework.stereotype.Service;

@Service
public class PerfTimelineRecorder {
    private final AdbClient adb;
    private final PerfMonitorCollector sampler;
    private final PerfTimelineStore store;
    public PerfTimelineRecorder(AdbClient adb,PerfMonitorCollector sampler,PerfTimelineStore store) {
        this.adb=adb;this.sampler=sampler;this.store=store;
    }

    public Capture open(long run,long game,String serial,String pkg,long period,double threshold) {
        Capture scope=new Capture(run,game,serial,pkg,Math.max(250,period),threshold);
        store.event(run,game,System.currentTimeMillis(),0,"BREAK","开始或接续本次游戏采集",null);
        scope.worker.start();
        return scope;
    }

    private record Position(int loop,String phase,Long loopId) {}
    public final class Capture implements AutoCloseable {
        private final long run,game,period;
        private final String serial,pkg;
        private final String segment=UUID.randomUUID().toString();
        private final PerfHotThreads hot;
        private final Thread worker;
        private volatile boolean closing;
        private volatile Position position=new Position(0,"开始",null);
        private boolean missing;
        private Long lastBirth;
        private Integer lastPid;
        private volatile RuntimeException storageFailure;

        private Capture(long run,long game,String serial,String pkg,long period,double threshold) {
            this.run=run;this.game=game;this.serial=serial;this.pkg=pkg;this.period=period;
            hot=new PerfHotThreads(adb,serial,threshold,period,store,run,game);
            worker=new Thread(this::betweenPhases,"perf-timeline-"+run+"-"+game);
        }

        public synchronized void phase(int loop,String label,Long loopId) {
            if(storageFailure!=null) throw new IllegalStateException("整场采样保存失败",storageFailure);
            position=new Position(loop,label,loopId);
            store.event(run,game,System.currentTimeMillis(),loop,"PHASE",label,null);
        }

        public synchronized void primary(PerfCollector.Sample s,int pid) {
            accept(position,pid,s);
        }
        private synchronized void accept(Position captured,Integer pid,PerfCollector.Sample sample) {
            if(closing || captured!=position)return;
            var quality=sample==null?null:sample.quality();
            boolean mixed=quality!=null && quality.sources()!=null && quality.sources().values().stream()
                    .anyMatch(s->s!=null && "CHANGED".equals(s.status()));
            if(pid==null || sample==null || mixed || sample.pssKb()==null && sample.cpuPercent()==null && sample.rssKb()==null) {
                hot.reset();
                if(!missing)store.event(run,game,System.currentTimeMillis(),captured.loop(),"GAP","无有效进程采样",null);
                missing=true;return;
            }
            Long birth=quality==null?null:quality.processStartTicks();
            if(missing || lastPid!=null && (!lastPid.equals(pid) || !Objects.equals(lastBirth,birth))) {
                hot.reset();
                store.event(run,game,sample.tsMillis(),captured.loop(),"BREAK",missing?"恢复采样":"进程身份变化",null);
            }
            lastPid=pid;lastBirth=birth;missing=false;
            store.point(run,game,segment,captured.loop(),captured.loopId(),captured.phase(),period,pid,sample);
            hot.observe(sample,captured.loop(),captured.phase());
        }

        private void betweenPhases() {
            PerfMonitorCollector.Reader reader=null;
            try {
                while(!closing) {
                    Position current=position;
                    if(!"局内".equals(current.phase())) {
                        PerfMonitorCollector.Reading reading=null;
                        try {
                            if(reader==null)reader=sampler.open(serial,pkg);
                            reading=reader.read();
                        } catch(RuntimeException transport) {reader=null;}
                        accept(current,reading==null?null:reading.pid(),reading==null?null:reading.sample());
                    } else reader=null;
                    Thread.sleep(period);
                }
            } catch(InterruptedException stop) {Thread.currentThread().interrupt();}
              catch(RuntimeException e) {storageFailure=e;}
        }
        @Override public void close() {
            closing=true;worker.interrupt();PerfHotThreads.join(worker);hot.close();
            store.event(run,game,System.currentTimeMillis(),position.loop(),"END",
                    storageFailure==null?"本次游戏采集结束":"时间线保存异常",null);
            if(storageFailure!=null)throw new IllegalStateException("整场采样保存失败",storageFailure);
        }
    }
}
