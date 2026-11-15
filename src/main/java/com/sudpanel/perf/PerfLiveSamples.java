package com.sudpanel.perf;

import java.util.ArrayDeque;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.UUID;

/** 独立实时监测的单进程只读窗口，不触发设备读取或持久化。 */
public final class PerfLiveSamples {
    public static final int CAPACITY = 300;

    public enum State { PREPARING, SAMPLING, FINISHED }
    public record Entry(long index, PerfCollector.Sample sample) {}
    public record Snapshot(String streamId, State state,
                           long sampleIntervalMs, int capacity, long totalSamples,
                           long evictedSamples, List<Entry> samples) {}

    private final ArrayDeque<Entry> samples = new ArrayDeque<>(CAPACITY);
    private String streamId;
    private long sampleIntervalMs;
    private State state = State.FINISHED;
    private long totalSamples;
    private boolean released;

    /** 新会话或换进程即开始新流，清空旧点并重置时间轴。 */
    public synchronized void begin(long sampleIntervalMs) {
        streamId = UUID.randomUUID().toString();
        this.sampleIntervalMs = Math.max(1, sampleIntervalMs);
        samples.clear();
        totalSamples = 0;
        released = false;
        state = State.PREPARING;
    }

    public synchronized void startSampling() {
        if (streamId != null && !released && state == State.PREPARING) state = State.SAMPLING;
    }

    /** 缺失指标保持 null；索引只按真实收到的采样递增，不按轮询次数补点。 */
    public synchronized void append(PerfCollector.Sample sample) {
        if (state != State.SAMPLING || released || sample == null) return;
        if (samples.size() == CAPACITY) samples.removeFirst();
        samples.addLast(new Entry(++totalSamples, immutableSample(sample)));
    }

    public synchronized void finish() {
        state = State.FINISHED;
    }

    /** 用于销毁；通常停止只finish并保留最后窗口供用户查看。 */
    public synchronized void release() {
        state = State.FINISHED;
        released = true;
        samples.clear();
    }

    public synchronized Snapshot snapshot() {
        if (streamId == null) return null;
        return new Snapshot(streamId, state, sampleIntervalMs, CAPACITY,
                totalSamples, totalSamples - samples.size(), List.copyOf(samples));
    }

    private static PerfCollector.Sample immutableSample(PerfCollector.Sample sample) {
        var quality = sample.quality();
        if (quality == null || quality.sources() == null) return sample;
        return sample.withQuality(new PerfCollector.Quality(quality.version(), quality.pid(),
                quality.durationMs(), quality.offsetMs(), quality.intervalMs(), quality.processStartTicks(),
                Collections.unmodifiableMap(new LinkedHashMap<>(quality.sources()))));
    }
}
