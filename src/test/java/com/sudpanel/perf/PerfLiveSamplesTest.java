package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.LinkedHashMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

class PerfLiveSamplesTest {
    private PerfCollector.Sample sample(long timestamp) {
        return new PerfCollector.Sample(timestamp, 1024, 2048, 120.0, 8, 2, 3, 8,
                100, 200, 300, 100, 200, 124);
    }

    @Test void windowKeepsActualNewest300PointsWithoutRenumberingOrDuplicatingPolls() {
        var live = new PerfLiveSamples();
        assertThat(live.snapshot()).isNull();
        live.begin(1000);
        assertThat(live.snapshot().state()).isEqualTo(PerfLiveSamples.State.PREPARING);
        live.append(sample(0));
        assertThat(live.snapshot().samples()).isEmpty();
        live.startSampling();
        for (int i = 1; i <= 350; i++) live.append(sample(i));
        var snapshot = live.snapshot();
        assertThat(snapshot.capacity()).isEqualTo(300);
        assertThat(snapshot.totalSamples()).isEqualTo(350);
        assertThat(snapshot.evictedSamples()).isEqualTo(50);
        assertThat(snapshot.samples()).hasSize(300);
        assertThat(snapshot.samples().getFirst().index()).isEqualTo(51);
        assertThat(snapshot.samples().getLast().index()).isEqualTo(350);
        for (int i = 0; i < 20; i++) assertThat(live.snapshot()).isEqualTo(snapshot);
    }

    @Test void newProcessStreamsHaveUniqueIdentityAndNeverCarryOverPreviousPoints() {
        var live = new PerfLiveSamples();
        live.begin(1000);
        live.startSampling();
        live.append(sample(1));
        var first = live.snapshot();
        live.finish();
        live.append(sample(2));
        assertThat(live.snapshot().state()).isEqualTo(PerfLiveSamples.State.FINISHED);
        assertThat(live.snapshot().samples()).hasSize(1);
        live.begin(1500);
        var retry = live.snapshot();
        assertThat(retry.streamId()).isNotEqualTo(first.streamId());
        assertThat(retry.state()).isEqualTo(PerfLiveSamples.State.PREPARING);
        assertThat(retry.samples()).isEmpty();
        assertThat(retry.totalSamples()).isZero();
        assertThat(retry.sampleIntervalMs()).isEqualTo(1500);
        live.startSampling();
        live.append(sample(3));
        assertThat(live.snapshot().samples().getFirst().index()).isEqualTo(1);
        live.begin(1000);
        assertThat(live.snapshot().streamId()).isNotIn(first.streamId(), retry.streamId());
        assertThat(live.snapshot().samples()).isEmpty();
        assertThat(first.samples()).hasSize(1);
    }

    @Test void snapshotsRetainMissingValuesAndFreezeNestedQualityMapsAndLists() throws Exception {
        var sources = new LinkedHashMap<String, PerfCollector.Source>();
        sources.put("cpu", new PerfCollector.Source("MISSING", "TOP_ONE_CORE", "unknown"));
        var missing = new PerfCollector.Sample(123, null, null, null, null, null, null, null,
                null, null, null, null, null, null,
                new PerfCollector.Quality(1, 42, 600L, 1000L, null, null, sources));
        var live = new PerfLiveSamples();
        live.begin(1000);
        live.startSampling();
        live.append(missing);
        var snapshot = live.snapshot();
        sources.clear();
        live.append(sample(456));
        live.release();
        assertThat(snapshot.samples()).hasSize(1);
        var stored = snapshot.samples().getFirst().sample();
        assertThat(stored.pssKb()).isNull();
        assertThat(stored.cpuPercent()).isNull();
        assertThat(stored.javaHeapKb()).isNull();
        assertThat(stored.quality().sources()).containsKey("cpu");
        assertThatThrownBy(() -> snapshot.samples().clear()).isInstanceOf(UnsupportedOperationException.class);
        assertThatThrownBy(() -> stored.quality().sources().clear()).isInstanceOf(UnsupportedOperationException.class);
        var json = new ObjectMapper().valueToTree(snapshot);
        assertThat(json.path("samples").get(0).path("sample").path("cpuPercent").isNull()).isTrue();
        assertThat(json.path("samples").get(0).path("sample").path("quality").path("offsetMs").asLong()).isEqualTo(1000);
    }

    @Test void concurrentReadersSeeConsistentBoundedSnapshotsWhileWriterAppends() throws Exception {
        var live = new PerfLiveSamples();
        live.begin(1000);
        live.startSampling();
        var start = new CountDownLatch(1);
        var writer = CompletableFuture.runAsync(() -> {
            try { assertThat(start.await(3, TimeUnit.SECONDS)).isTrue(); }
            catch (InterruptedException failure) { throw new AssertionError(failure); }
            for (int i = 1; i <= 3000; i++) live.append(sample(i));
        });
        start.countDown();
        for (int i = 0; i < 1000; i++) {
            var snapshot = live.snapshot();
            assertThat(snapshot.samples().size()).isLessThanOrEqualTo(300);
            assertThat(snapshot.evictedSamples() + snapshot.samples().size()).isEqualTo(snapshot.totalSamples());
            if (!snapshot.samples().isEmpty()) {
                assertThat(snapshot.samples().getFirst().index()).isEqualTo(snapshot.evictedSamples() + 1);
                assertThat(snapshot.samples().getLast().index()).isEqualTo(snapshot.totalSamples());
                long expected = snapshot.samples().getFirst().index();
                for (var entry : snapshot.samples()) assertThat(entry.index()).isEqualTo(expected++);
            }
        }
        writer.get(5, TimeUnit.SECONDS);
        assertThat(live.snapshot().totalSamples()).isEqualTo(3000);
    }

    @Test void releaseDropsAllPointsAndRejectsLateSamplesUntilExplicitNewAttempt() {
        var live = new PerfLiveSamples();
        live.begin(1000);
        live.startSampling();
        live.append(sample(1));
        String stream = live.snapshot().streamId();
        live.release();
        live.startSampling();
        live.append(sample(2));
        assertThat(live.snapshot().state()).isEqualTo(PerfLiveSamples.State.FINISHED);
        assertThat(live.snapshot().streamId()).isEqualTo(stream);
        assertThat(live.snapshot().samples()).isEmpty();
        assertThat(live.snapshot().totalSamples()).isEqualTo(1);
        assertThat(live.snapshot().evictedSamples()).isEqualTo(1);
        live.begin(1000);
        assertThat(live.snapshot().streamId()).isNotEqualTo(stream);
        assertThat(live.snapshot().samples()).isEmpty();
    }

}
