package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;

import java.util.*;
import java.util.function.IntFunction;
import org.junit.jupiter.api.Test;

class PerfGameSearchTest {
    private static final String TARGET = "目标游戏(Custom)", RID = "fixture:id/game";

    @Test void currentScreenIsCheckedWithoutScrolling() {
        var d = new ListDevice(6, 2, 2);
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.FOUND);
        assertThat(d.gestures).isEmpty();
        assertThat(d.taps).hasSize(1);
    }

    @Test void visibleTargetDoesNotRequireAScrollContainerOrParentBounds() {
        var d = new ListDevice(1, 0, 0);
        d.frames = page -> "<hierarchy><node resource-id=\"" + RID + "\" text=\"" + TARGET
                + "\" bounds=\"[20,30][120,130]\"/></hierarchy>";
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.FOUND);
        assertThat(d.taps.get(0)).containsExactly(70, 80);
        assertThat(d.gestures).isEmpty();
    }

    @Test void targetBelowInitialScreenUsesTheTargetColumnAndOverlappingSwipes() {
        var d = new ListDevice(8, 1, 5);
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.FOUND);
        assertThat(d.gestures).hasSize(4);
        for (int[] gesture : d.gestures) {
            assertThat(gesture[0]).isBetween(720, 1440);
            assertThat(gesture[1]).isBetween(200, 2200);
            assertThat(gesture[2]).isBetween(200, 2200);
            assertThat(gesture[1] - gesture[2]).isEqualTo(1000);
        }
    }

    @Test void targetAboveInitialScreenIsCheckedDuringReverseTraversal() {
        var d = new ListDevice(6, 3, 1);
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.FOUND);
        assertThat(d.page).isEqualTo(1);
        assertThat(d.gestures.stream().anyMatch(g -> g[1] < g[2])).isTrue();
        assertThat(d.taps).hasSize(1);
    }

    @Test void rowWrappersDoNotShrinkTheScrollableViewportToOneRow() {
        var d = new ListDevice(3, 0, 2);
        d.frames = page -> screen(page == 2 ? TARGET : "其它游戏" + page + "(Custom)")
                .replace("<node resource-id=\"" + RID + "\" text=", "<node bounds=\"[720,500][1440,700]\"><node resource-id=\"" + RID + "\" text=")
                .replace("/></node>", "/></node></node>");
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.FOUND);
        assertThat(d.gestures.get(0)[1] - d.gestures.get(0)[2]).isEqualTo(1000);
    }

    @Test void sharedRecyclerStillScrollsInsideTheTargetColumn() {
        var d = new ListDevice(3, 0, 2);
        d.frames = page -> "<hierarchy><node bounds=\"[0,0][1440,2400]\">"
                + "<node scrollable=\"true\" bounds=\"[0,200][1440,2200]\">"
                + "<node resource-id=\"" + RID + "\" text=\"标准游戏\" bounds=\"[0,500][700,700]\"/>"
                + "<node resource-id=\"" + RID + "\" text=\"" + (page == 2 ? TARGET : "其它游戏(Custom)")
                + "\" bounds=\"[740,500][1440,700]\"/></node></node></hierarchy>";
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.FOUND);
        assertThat(d.gestures).hasSize(2);
        assertThat(d.gestures.get(0)[0]).isEqualTo(1090);
    }

    @Test void absentGameStopsAtBothBoundariesInsteadOfRepeatedlyBouncing() {
        var d = new ListDevice(3, 1, -1);
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.NOT_FOUND);
        assertThat(d.gestures.size()).isLessThanOrEqualTo(9);
        assertThat(d.taps).isEmpty();
        long changes = 0;
        for (int i = 1; i < d.gestures.size(); i++)
            if (Integer.signum(d.gestures.get(i)[1] - d.gestures.get(i)[2])
                    != Integer.signum(d.gestures.get(i - 1)[1] - d.gestures.get(i - 1)[2])) changes++;
        assertThat(changes).isEqualTo(1);
    }

    @Test void unreadableOrMissingListDoesNotProduceBlindGestures() {
        for (String xml : List.of("", "<hierarchy><node", "<hierarchy><node text=\"加载中\"/></hierarchy>")) {
            var d = new ListDevice(3, 1, 2);
            d.frames = page -> xml;
            assertThat(find(d)).isEqualTo(PerfGameSearch.Result.UNREADABLE);
            assertThat(d.dumps).isEqualTo(3);
            assertThat(d.gestures).isEmpty();
            assertThat(d.taps).isEmpty();
        }
    }

    @Test void cancellationDuringDumpNeverClicksTheLateMatchingItem() {
        var d = new ListDevice(3, 0, 0);
        d.cancelOnDump = true;
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.STOPPED);
        assertThat(d.taps).isEmpty();
        assertThat(d.gestures).isEmpty();
    }

    @Test void timeBudgetAndGestureBudgetBothStopBeforeFurtherInput() {
        var slow = new ListDevice(3, 0, 0);
        slow.dumpNanos = PerfGameSearch.TIME_LIMIT_NANOS;
        assertThat(find(slow)).isEqualTo(PerfGameSearch.Result.LIMIT);
        assertThat(slow.taps).isEmpty();
        var endless = new ListDevice(1000, 0, 999);
        assertThat(find(endless)).isEqualTo(PerfGameSearch.Result.LIMIT);
        assertThat(endless.gestures).hasSize(PerfGameSearch.MAX_SWIPES);
        assertThat(endless.taps).isEmpty();
    }

    @Test void namesMustMatchExactlyAndDuplicateMatchesDoNotGetClicked() {
        var similar = new ListDevice(1, 0, 0);
        similar.frames = page -> screen("目标游戏体验版(Custom)");
        assertThat(find(similar)).isEqualTo(PerfGameSearch.Result.NOT_FOUND);
        assertThat(similar.taps).isEmpty();
        var duplicate = new ListDevice(1, 0, 0);
        duplicate.frames = page -> screen(TARGET).replace("</node></node></hierarchy>",
                "<node resource-id=\"" + RID + "\" text=\"" + TARGET
                        + "\" bounds=\"[720,800][1440,1000]\"/></node></node></hierarchy>");
        assertThat(find(duplicate)).isEqualTo(PerfGameSearch.Result.AMBIGUOUS);
        assertThat(duplicate.taps).isEmpty();
    }

    @Test void clippedBoundsKeepClicksInsideTheVisibleViewportOnSmallScreens() {
        var d = new ListDevice(1, 0, 0);
        d.frames = page -> "<hierarchy><node bounds=\"[0,0][600,900]\">"
                + "<node scrollable=\"true\" bounds=\"[300,100][600,1500]\">"
                + "<node resource-id=\"" + RID + "\" text=\"" + TARGET
                + "\" bounds=\"[300,850][600,1050]\"/></node></node></hierarchy>";
        assertThat(find(d)).isEqualTo(PerfGameSearch.Result.FOUND);
        assertThat(d.taps.get(0)).containsExactly(450, 875);
    }

    private static PerfGameSearch.Result find(ListDevice d) {
        return PerfGameSearch.find(TARGET, RID, d, () -> d.active, () -> d.nanos, count -> {});
    }

    private static final class ListDevice implements PerfGameSearch.Device {
        final int pages, target;
        int page, dumps;
        long nanos, dumpNanos;
        boolean active = true, cancelOnDump;
        IntFunction<String> frames;
        final List<int[]> gestures = new ArrayList<>(), taps = new ArrayList<>();
        ListDevice(int pages, int page, int target) { this.pages = pages; this.page = page; this.target = target; }
        public String dump() {
            dumps++;
            nanos += dumpNanos;
            if (cancelOnDump) active = false;
            return frames == null ? screen(page == target ? TARGET : "其它游戏" + page + "(Custom)") : frames.apply(page);
        }
        public void swipe(int x, int fromY, int toY) {
            gestures.add(new int[] {x, fromY, toY});
            if (x <= 720 || x >= 1440) throw new AssertionError("滚动到了另一列");
            page = Math.max(0, Math.min(pages - 1, page + (fromY > toY ? 1 : -1)));
        }
        public void tap(int x, int y) { taps.add(new int[] {x, y}); }
        public void pause(long millis) { nanos += millis * 1_000_000; }
    }

    private static String screen(String name) {
        return "<hierarchy><node bounds=\"[0,0][1440,2400]\">"
                + "<node scrollable=\"true\" bounds=\"[0,200][720,2200]\">"
                + "<node resource-id=\"" + RID + "\" text=\"标准游戏\" bounds=\"[0,500][720,700]\"/></node>"
                + "<node scrollable=\"true\" bounds=\"[720,200][1440,2200]\">"
                + "<node resource-id=\"" + RID + "\" text=\"" + name + "\" bounds=\"[720,500][1440,700]\"/>"
                + "</node></node></hierarchy>";
    }
}
