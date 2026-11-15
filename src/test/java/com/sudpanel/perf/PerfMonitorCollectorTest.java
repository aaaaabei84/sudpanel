package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.sudpanel.adb.AdbClient;
import java.util.ArrayList;
import java.util.Collections;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class PerfMonitorCollectorTest {
    AdbClient adb;
    PerfMonitorCollector collector;

    @BeforeEach void setup() {
        adb = mock(AdbClient.class);
        collector = new PerfMonitorCollector(adb, new PerfCollector(adb));
        when(adb.shell("fixture", "getconf CLK_TCK", 3)).thenReturn(new AdbClient.ExecResult(0, "100\n", ""));
    }

    String stat(int pid, long cpu, long started) {
        var fields = new ArrayList<>(Collections.nCopies(20, "0"));
        fields.set(0, "S"); fields.set(11, Long.toString(cpu)); fields.set(12, "0"); fields.set(19, Long.toString(started));
        return pid + " (name with ) parentheses) " + String.join(" ", fields);
    }

    String section(String name, String text, int rc) {
        return "__SP_BEGIN_" + name + "\n" + text + "\n__SP_END_" + name + "_" + rc + "\n";
    }

    String frame(int pid, long cpu, long started, double uptime) {
        return "__SP_PID_" + pid + "\n" + section("processStart", stat(pid, cpu, started), 0)
                + section("uptime", uptime + " 0.00", 0) + section("cores", "0-7", 0)
                + section("meminfo", "Java Heap: 100\nNative Heap: 200\nGraphics: 300\nCode: 100\nPrivate Other: 200\nSystem: 124\nTOTAL PSS: 1024 TOTAL RSS: 2048", 0)
                + section("process", stat(pid, cpu, started), 0);
    }

    @Test void firstPointHasNoCpuThenActualDeviceTickAndUptimeDeltasProduceOneCoreCpuAndRealZero() {
        var reader = collector.open("fixture", "com.fixture.app");
        assertThat(reader.parse(frame(42, 100, 10, 100.0), 1, 150).sample().cpuPercent()).isNull();
        var second = reader.parse(frame(42, 150, 10, 100.25), 2, 140).sample();
        assertThat(second.cpuPercent()).isEqualTo(200.0);
        assertThat(second.cpuCores()).isEqualTo(8);
        assertThat(second.quality().durationMs()).isEqualTo(140);
        assertThat(second.quality().sources().get("cpu").source()).isEqualTo("PROC_STAT_DELTA_ONE_CORE");
        assertThat(reader.parse(frame(42, 150, 10, 100.5), 3, 140).sample().cpuPercent()).isEqualTo(0.0);
        verify(adb, times(1)).shell("fixture", "getconf CLK_TCK", 3);
    }

    @Test void preservesTotalMemoryAndSixPssPartsWithoutCollectingThreadsOrConnections() {
        var point = collector.open("fixture", "com.fixture.app").parse(frame(42, 100, 10, 100), 1, 150).sample();
        assertThat(point.pssKb()).isEqualTo(1024); assertThat(point.rssKb()).isEqualTo(2048);
        assertThat(point.javaHeapKb()).isEqualTo(100); assertThat(point.nativeHeapKb()).isEqualTo(200);
        assertThat(point.graphicsKb()).isEqualTo(300); assertThat(point.codeKb()).isEqualTo(100);
        assertThat(point.privateOtherKb()).isEqualTo(200); assertThat(point.systemKb()).isEqualTo(124);
        assertThat(point.threadCount()).isNull(); assertThat(point.wsThreadCount()).isNull(); assertThat(point.netConnections()).isNull();
    }

    @Test void pidOrStartTimeChangesAndCounterRollbacksNeverJoinCpuBaselines() {
        var reader = collector.open("fixture", "com.fixture.app");
        reader.parse(frame(42, 100, 10, 100), 1, 150);
        assertThat(reader.parse(frame(77, 200, 10, 100.25), 2, 150).sample().cpuPercent()).isNull();
        assertThat(reader.parse(frame(77, 250, 20, 100.5), 3, 150).sample().cpuPercent()).isNull();
        assertThat(reader.parse(frame(77, 200, 20, 100.75), 4, 150).sample().cpuPercent()).isNull();
        assertThat(reader.parse(frame(77, 201, 20, 100.75), 5, 150).sample().cpuPercent()).isNull();
        assertThat(reader.parse("__SP_PID_NONE__\n", 6, 1).pid()).isNull();
        assertThat(reader.parse(frame(77, 250, 20, 101), 7, 150).sample().cpuPercent()).isNull();
    }

    @Test void changedDuringReadIsMarkedAndCannotSeedNextCpuDelta() {
        var reader = collector.open("fixture", "com.fixture.app");
        String changed = frame(42, 100, 10, 100).replace(section("process", stat(42, 100, 10), 0), section("process", stat(42, 100, 20), 0));
        var sample = reader.parse(changed, 1, 150).sample();
        assertThat(sample.quality().sources().get("process").status()).isEqualTo("CHANGED");
        assertThat(sample.cpuPercent()).isNull();
        assertThat(reader.parse(frame(42, 200, 20, 100.25), 2, 150).sample().cpuPercent()).isNull();
    }

    @Test void unavailableClockOrDeniedProcessDataRemainsUnknownInsteadOfGuessingCpu() {
        when(adb.shell("fixture", "getconf CLK_TCK", 3)).thenReturn(new AdbClient.ExecResult(1, "", ""));
        var reader = collector.open("fixture", "com.fixture.app");
        reader.parse(frame(42, 100, 10, 100), 1, 150);
        assertThat(reader.parse(frame(42, 150, 10, 100.25), 2, 150).sample().cpuPercent()).isNull();
        String denied = frame(42, 200, 10, 100.5).replace(section("processStart", stat(42, 200, 10), 0), section("processStart", "Permission denied", 1));
        var point = reader.parse(denied, 3, 150).sample();
        assertThat(point.cpuPercent()).isNull(); assertThat(point.pssKb()).isEqualTo(1024);
        assertThat(point.quality().sources().get("process").status()).isEqualTo("INCOMPLETE");
    }

    @Test void oneReadOnlyCommandPerPointWithNoTopThreadOrTcpAndClockReadOnce() {
        when(adb.shell(eq("fixture"), contains("sp_section"), eq(5L)))
                .thenReturn(new AdbClient.ExecResult(0, frame(42, 100, 10, 100), ""),
                        new AdbClient.ExecResult(0, frame(42, 150, 10, 100.25), ""));
        var reader = collector.open("fixture", "com.fixture.app");
        assertThat(reader.read().sample().cpuPercent()).isNull();
        assertThat(reader.read().sample().cpuPercent()).isEqualTo(200.0);
        var commands = org.mockito.ArgumentCaptor.forClass(String.class);
        verify(adb, times(3)).shell(eq("fixture"), commands.capture(), anyLong());
        assertThat(commands.getAllValues()).allSatisfy(command -> assertThat(command)
                .doesNotContain("top ", "/task/", "/net/tcp", "am start", "input ", "settings "));
        assertThat(commands.getAllValues().stream().filter("getconf CLK_TCK"::equals)).hasSize(1);
        assertThat(commands.getAllValues().stream().filter(command -> command.contains("sp_section")).toList())
                .allSatisfy(command -> assertThat(command).contains("dumpsys meminfo --local -s $sp_pid"));
    }
}
