package com.sudpanel.perf;

import com.sudpanel.adb.AdbClient;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.stereotype.Service;

/** 独立监测的轻量只读采样；不改变性能任务的完整采样及其判据。 */
@Service
public class PerfMonitorCollector {
    private final AdbClient adb;
    private final PerfCollector memoryParser;

    public record Reading(Integer pid, PerfCollector.Sample sample) {}
    private record Counter(long ticks, long processTicks, double uptime) {}
    private record Section(String text, int exitCode) {
        boolean readable() { return exitCode == 0 && !text.isBlank()
                && !text.toLowerCase(java.util.Locale.ROOT).contains("permission denied")
                && !text.toLowerCase(java.util.Locale.ROOT).contains("not permitted"); }
    }

    public PerfMonitorCollector(AdbClient adb, PerfCollector memoryParser) {
        this.adb = adb; this.memoryParser = memoryParser;
    }

    public Reader open(String serial, String packageName) {
        if (packageName == null || packageName.length() > 255
                || !packageName.matches("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+"))
            throw new IllegalArgumentException("应用包名无效");
        Long clockTicks = null;
        try {
            var result = adb.shell(serial, "getconf CLK_TCK", 3);
            if (result != null && result.ok() && result.out() != null) {
                long parsed = Long.parseLong(result.out().trim());
                if (parsed > 0 && parsed <= 1_000_000) clockTicks = parsed;
            }
        } catch (RuntimeException unavailable) { /* 设备未提供时钟频率时，不猜测 CPU 值。 */ }
        return new Reader(serial, packageName, clockTicks);
    }

    public final class Reader {
        private final String serial, packageName;
        private final Long clockTicks;
        private Integer previousPid;
        private Counter previous;

        Reader(String serial, String packageName, Long clockTicks) {
            this.serial = serial; this.packageName = packageName; this.clockTicks = clockTicks;
        }

        public Reading read() {
            String prefix = "sp_section(){ echo __SP_BEGIN_$1; sp_name=$1; shift; \"$@\" 2>&1; sp_rc=$?; echo __SP_END_${sp_name}_$sp_rc; }; ";
            String command = prefix + "sp_pids=$(pidof " + packageName + "); set -- $sp_pids; sp_pid=$1; "
                    + "case $sp_pid in ''|*[!0-9]*) echo __SP_PID_NONE__; exit 0;; esac; "
                    + "echo __SP_PID_$sp_pid; sp_section processStart cat /proc/$sp_pid/stat; "
                    + "sp_section uptime cat /proc/uptime; sp_section cores cat /sys/devices/system/cpu/online; "
                    + "sp_section meminfo dumpsys meminfo --local -s $sp_pid; sp_section process cat /proc/$sp_pid/stat";
            long begin = System.nanoTime();
            var result = adb.shell(serial, command, 5);
            if (result == null || !result.ok() || result.out() == null || result.out().length() > 1_048_576) {
                previous = null; previousPid = null;
                throw new IllegalStateException("无法读取实时采样");
            }
            return parse(result.out(), System.currentTimeMillis(), (System.nanoTime() - begin) / 1_000_000);
        }

        Reading parse(String output, long timestamp, long durationMs) {
            if (output.lines().anyMatch("__SP_PID_NONE__"::equals)) {
                previous = null; previousPid = null; return new Reading(null, null);
            }
            Integer pid = null;
            var sections = new LinkedHashMap<String, Section>();
            String current = null; var text = new StringBuilder();
            for (String line : output.split("\n")) {
                if (current == null && line.startsWith("__SP_PID_")) {
                    try { pid = Integer.valueOf(line.substring(9).trim()); }
                    catch (NumberFormatException invalid) { throw new IllegalStateException("采样进程标识无效"); }
                } else if (current == null && line.startsWith("__SP_BEGIN_")) {
                    current = line.substring(11).trim(); text = new StringBuilder();
                } else if (current != null && line.startsWith("__SP_END_" + current + "_")) {
                    try { sections.put(current, new Section(text.toString(), Integer.parseInt(line.substring(line.lastIndexOf('_') + 1).trim()))); }
                    catch (NumberFormatException invalid) { /* 不完整段按缺失处理。 */ }
                    current = null;
                } else if (current != null) text.append(line).append('\n');
            }
            if (pid == null || pid < 1) {
                previous = null; previousPid = null; throw new IllegalStateException("采样进程标识缺失");
            }
            var sources = new LinkedHashMap<String, PerfCollector.Source>();
            for (String name : new String[]{"processStart", "uptime", "cores", "meminfo", "process"}) {
                var section = sections.get(name);
                sources.put(name, new PerfCollector.Source(section != null && section.readable() ? "OK" : "MISSING",
                        name.toUpperCase(java.util.Locale.ROOT), section != null && section.readable() ? null : "未取得完整可读输出"));
            }
            var before = counter(readable(sections, "processStart"), pid, readable(sections, "uptime"));
            var after = counter(readable(sections, "process"), pid, readable(sections, "uptime"));
            boolean changed = before != null && after != null && before.processTicks != after.processTicks;
            if (changed) sources.put("process", new PerfCollector.Source("CHANGED", "PROC_STAT", "采样期间进程已变化"));
            else if (before == null || after == null)
                sources.put("process", new PerfCollector.Source("INCOMPLETE", "PROC_STAT", "采样前后进程身份未完整核对"));
            Double cpu = null;
            if (!changed && before != null && after != null && clockTicks != null
                    && pid.equals(previousPid) && previous != null && previous.processTicks == before.processTicks
                    && before.uptime > previous.uptime && before.ticks >= previous.ticks) {
                double value = (before.ticks - previous.ticks) * 100.0 / clockTicks / (before.uptime - previous.uptime);
                if (Double.isFinite(value) && value >= 0) cpu = value;
            }
            previous = !changed && before != null && after != null ? before : null;
            previousPid = previous == null ? null : pid;
            var memory = memoryParser.parse(timestamp, readable(sections, "meminfo"), pid);
            Integer cores = null;
            String online = readable(sections, "cores").trim();
            if (online.matches("[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*")) cores = PerfCollector.parseCpuOnline(online);
            sources.put("cpu", new PerfCollector.Source(cpu == null ? "MISSING" : "OK", "PROC_STAT_DELTA_ONE_CORE",
                    cpu == null ? "首点、时钟频率或完整进程增量未知" : null));
            sources.put("pss", new PerfCollector.Source(memory.pssKb() == null ? "MISSING" : "OK", "MEMINFO", null));
            sources.put("rss", new PerfCollector.Source(memory.rssKb() == null ? "MISSING" : "OK", "MEMINFO_TOTAL_RSS", null));
            var quality = new PerfCollector.Quality(1, pid, durationMs, null, null,
                    after == null ? null : after.processTicks, Map.copyOf(sources));
            return new Reading(pid, new PerfCollector.Sample(timestamp, memory.pssKb(), memory.rssKb(), cpu,
                    null, null, null, cores, memory.javaHeapKb(), memory.nativeHeapKb(), memory.graphicsKb(),
                    memory.codeKb(), memory.privateOtherKb(), memory.systemKb(), quality));
        }
    }

    private static String readable(Map<String, Section> sections, String name) {
        var section = sections.get(name); return section != null && section.readable() ? section.text : "";
    }

    private static Counter counter(String stat, int expectedPid, String uptime) {
        try {
            int end = stat.lastIndexOf(')');
            if (end < 0 || Integer.parseInt(stat.substring(0, stat.indexOf(' '))) != expectedPid) return null;
            String[] fields = stat.substring(end + 1).trim().split("\\s+");
            long user = Long.parseLong(fields[11]), system = Long.parseLong(fields[12]), started = Long.parseLong(fields[19]);
            double seconds = Double.parseDouble(uptime.trim().split("\\s+")[0]);
            if (user < 0 || system < 0 || started < 0 || !Double.isFinite(seconds) || seconds <= 0) return null;
            return new Counter(Math.addExact(user, system), started, seconds);
        } catch (RuntimeException invalid) { return null; }
    }
}
