package com.sudpanel.walkthrough;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.Instant;
import java.util.List;
import java.util.regex.Pattern;

/** 只读日志窗口：设备同钟时间排除迟到旧行，唯一文本锚点检查日志连续性。 */
final class WalkthroughLogWindow {
    static final String CLOCK_COMMAND = "date +%s.%N && cat /proc/uptime && cat /proc/sys/kernel/random/boot_id";
    private static final long CLOCK_TOLERANCE_US = 250_000;
    private static final Pattern EPOCH_LINE = Pattern.compile("^\\s*(\\d{9,12}\\.\\d{3,9})\\s+\\d+\\s+\\d+\\s+[VDIWEFAS]\\s+.*$");
    record Clock(long epochMicros, long uptimeMicros, String bootId) {
        String instant() { return Instant.ofEpochSecond(epochMicros / 1_000_000, epochMicros % 1_000_000 * 1000).toString(); }
    }
    record Boundary(int version, String anchor, Clock clock) {}
    record Snapshot(String text, Clock clock, String warning) {
        String capturedAt() { return clock == null ? null : clock.instant(); }
    }
    record Delta(String text, String warning) {}
    private final AdbClient adb;
    private final ObjectMapper json;

    WalkthroughLogWindow(AdbClient adb, ObjectMapper json) { this.adb = adb; this.json = json; }

    Snapshot read(String serial) { return read(serial,null); }

    Snapshot read(String serial,Integer pid) {
        try {
            Clock before = clock(serial);
            var args=new java.util.ArrayList<>(List.of("-s",serial,"logcat","-d","-v","epoch","-v","usec"));
            if(pid!=null){args.add("--pid");args.add(Integer.toString(pid));}
            AdbClient.ExecResult result=adb.raw(args);
            if (result == null || !result.ok() || result.out() == null)
                return failed("读取设备日志失败，本次未取得有效证据；请检查设备连接后恢复或重新采集。");
            Clock after = clock(serial);
            if (!continuous(before, after)) return failed("读取期间设备时钟或启动身份发生变化，日志时间边界不可靠；请重新建立起点后操作。");
            String text = result.out().replace("\r\n", "\n").replace('\r', '\n');
            // 不把不支持 epoch 的 ROM 或无时间戳正文当成已完成时间过滤。
            for (String line : text.lines().toList()) {
                if (ignored(line)) continue;
                if (!EPOCH_LINE.matcher(line).matches()) return failed("设备日志未提供可识别的 epoch 时间，无法限定本项开始后的范围；本次证据不可用于通过判定。");
            }
            return new Snapshot(text, after, null);
        } catch (RuntimeException failed) {
            return failed("读取设备时间或日志失败，无法确认本项时间范围；请检查连接后恢复或重新采集。");
        }
    }

    String boundary(Snapshot snapshot) {
        if (snapshot.warning() != null || snapshot.clock() == null) return null;
        try { return json.writeValueAsString(new Boundary(1, tail(snapshot.text()), snapshot.clock())); }
        catch (Exception failed) { throw new IllegalStateException("走查日志边界无法保存", failed); }
    }

    Delta difference(String encoded, Snapshot snapshot) {
        Boundary start;
        try {
            start = encoded == null ? null : json.readValue(encoded, Boundary.class);
            if (start == null || start.version() != 1 || start.anchor() == null || start.clock() == null
                    || start.clock().bootId() == null || start.clock().epochMicros() <= 0 || start.clock().uptimeMicros() < 0)
                throw new IllegalArgumentException("missing boundary");
        } catch (Exception invalid) {
            return new Delta("", "本项缺少有效的设备时间起点，本次仅重建边界；请重新执行操作后采集。");
        }
        if (!continuous(start.clock(), snapshot.clock()))
            return new Delta("", "设备已重启、时钟回拨或时间发生跳变，本次仅重建边界；请重新执行本项操作后采集。");
        String clean = trimEnd(snapshot.text()), baseline = start.anchor();
        String delta;
        if (baseline.isEmpty()) delta = clean;
        else {
            int first = clean.indexOf(baseline), last = clean.lastIndexOf(baseline);
            if (first < 0 || first != last || (first > 0 && clean.charAt(first - 1) != '\n'))
                return new Delta("", "设备日志边界已滚出或存在歧义，本次仅重建起点，没有把旧日志当作当前证据；请重新操作后采集。");
            int end = first + baseline.length();
            if (end < clean.length() && clean.charAt(end) != '\n')
                return new Delta("", "日志边界不完整，本次仅重建起点，请重新操作后采集。");
            delta = end == clean.length() ? "" : clean.substring(end + 1);
        }
        StringBuilder kept = new StringBuilder();
        for (String line : delta.lines().toList()) {
            if (ignored(line)) continue;
            var match = EPOCH_LINE.matcher(line);
            if (!match.matches()) return new Delta("", "日志时间格式无法识别，本次仅重建边界，请重新操作后采集。");
            long at = micros(match.group(1));
            if (at > snapshot.clock().epochMicros())
                return new Delta("", "日志时间晚于本次设备读取时间，时间范围不可靠；请重新操作后采集。");
            // 微秒同界排除；不向下舍入到毫秒将起点之前的同毫秒旧日志混入。
            if (at <= start.clock().epochMicros()) continue;
            if (!kept.isEmpty()) kept.append('\n');
            kept.append(line);
        }
        return new Delta(kept.toString(), null);
    }

    Clock clock(String serial) {
        return parseClock(adb.shell(serial,CLOCK_COMMAND,10));
    }
    Clock markAndTap(String serial,int x,int y) {
        return parseClock(adb.shell(serial,CLOCK_COMMAND+" && input tap "+x+" "+y,10));
    }
    private Clock parseClock(AdbClient.ExecResult result) {
        if (result == null || !result.ok() || result.out() == null) throw new IllegalStateException("device clock unavailable");
        String[] lines = result.out().strip().split("\\R");
        if (lines.length != 3 || !lines[0].matches("\\d{9,12}\\.\\d{6,9}")
                || !lines[1].matches("\\d+\\.\\d+\\s+\\d+\\.\\d+")
                || !lines[2].matches("[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"))
            throw new IllegalStateException("device clock format unsupported");
        return new Clock(micros(lines[0]), micros(lines[1].split("\\s+")[0]), lines[2].toLowerCase(java.util.Locale.ROOT));
    }
    static boolean continuous(Clock before, Clock after) {
        if (before == null || after == null || !before.bootId().equals(after.bootId())) return false;
        long wall = after.epochMicros() - before.epochMicros(), elapsed = after.uptimeMicros() - before.uptimeMicros();
        return wall >= 0 && elapsed >= 0 && Math.abs(wall - elapsed) <= CLOCK_TOLERANCE_US;
    }
    private static long micros(String value) { return new BigDecimal(value).movePointRight(6).setScale(0, RoundingMode.FLOOR).longValueExact(); }
    private static boolean ignored(String line) { return line.isBlank() || line.startsWith("--------- beginning of ") || line.startsWith("--------- switch to "); }
    private static Snapshot failed(String warning) { return new Snapshot("", null, warning); }
    private static String tail(String text) {
        String clean = trimEnd(text);
        if (clean.isEmpty()) return "";
        int start = clean.length(), lines = 0;
        while (start > 0 && lines < 32) { start = clean.lastIndexOf('\n', start - 1); if (start < 0) return clean; lines++; }
        return clean.substring(start + 1);
    }
    private static String trimEnd(String text) { int end = text.length(); while (end > 0 && text.charAt(end - 1) == '\n') end--; return text.substring(0, end); }
}
