package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.sudpanel.adb.AdbClient;
import com.sudpanel.config.AppProperties;
import com.sudpanel.locator.UiLocator;
import java.lang.reflect.InvocationTargetException;
import java.util.List;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class PerfGameSearchIntegrationTest {
    @Test void findsOffscreenGameByScrollingItsOwnColumn() throws Exception {
        findOffscreen(false);
    }

    @Test void slowDragDoesNotFlingPastTheGameBetweenTwoScreens() throws Exception {
        findOffscreen(true);
    }

    private void findOffscreen(boolean withFling) throws Exception {
        var adb = mock(AdbClient.class);
        var calibration = mock(CalibrationService.class);
        var repo = mock(PerfRepository.class, RETURNS_DEEP_STUBS);
        var page = new AtomicInteger();
        when(calibration.rid("perf_game_list_item")).thenReturn("fixture:id/game");
        when(adb.getState("fixture-device")).thenReturn("device");
        when(adb.isScreenOn("fixture-device")).thenReturn(true);
        when(adb.uiDump("fixture-device")).thenAnswer(call -> screen(page.get()));
        when(adb.shell(eq("fixture-device"), startsWith("input swipe "), anyLong())).thenAnswer(call -> {
            String[] words = ((String) call.getArgument(1)).split(" ");
            int x = Integer.parseInt(words[2]);
            int from = Integer.parseInt(words[3]), to = Integer.parseInt(words[5]);
            // 两列各自滚动：手势落在左列不会改变右列的目标游戏。
            if (x > 720 && x < 1440) {
                int distance = withFling && Integer.parseInt(words[6]) < 900 ? 2 : 1;
                page.updateAndGet(current -> Math.max(0, Math.min(2, current + (from > to ? distance : -distance))));
            }
            return null;
        });
        var service = new PerfRunService(adb, new UiLocator(), mock(PerfCollector.class), repo,
                mock(PerfJudge.class), mock(AppProperties.class), calibration);
        var state = new PerfRunService.PerfRunState(1, "fixture-device", PerfRunService.Mode.NORMAL, List.of(1L));
        var method = PerfRunService.class.getDeclaredMethod("ensureOnListAndTapGame", PerfRunService.PerfRunState.class, String.class);
        method.setAccessible(true);
        var worker = Executors.newSingleThreadExecutor();
        Future<?> task = worker.submit(() -> {
            try { method.invoke(service, state, "目标游戏(Custom)"); }
            catch (InvocationTargetException failure) { throw new RuntimeException(failure.getCause()); }
            catch (ReflectiveOperationException failure) { throw new RuntimeException(failure); }
        });
        try {
            assertThatCode(() -> task.get(5, TimeUnit.SECONDS)).doesNotThrowAnyException();
            verify(adb).tap("fixture-device", 1080, 600);
            assertThat(page.get()).isEqualTo(1);
        } finally {
            state.status = "STOPPED";
            task.cancel(true);
            worker.shutdownNow();
            assertThat(worker.awaitTermination(3, TimeUnit.SECONDS)).isTrue();
        }
    }

    private static String screen(int page) {
        String name = page == 1 ? "目标游戏(Custom)" : "其它游戏" + page + "(Custom)";
        return "<hierarchy><node bounds=\"[0,0][1440,2400]\">"
                + "<node scrollable=\"true\" bounds=\"[0,200][720,2200]\">"
                + "<node resource-id=\"fixture:id/game\" text=\"标准游戏\" bounds=\"[0,500][720,700]\"/></node>"
                + "<node scrollable=\"true\" bounds=\"[720,200][1440,2200]\">"
                + "<node resource-id=\"fixture:id/game\" text=\"" + name + "\" bounds=\"[720,500][1440,700]\"/>"
                + "</node></node></hierarchy>";
    }
}
