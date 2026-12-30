package com.sudpanel.logcat;

import java.util.ArrayList;
import java.util.List;

/**
 * 对设备窗口进行精确行匹配。reset 表示读取位置需要重建，已采集的本地历史仍然有效。
 */
public final class LogcatTail {
    public static final int MAX_WINDOW_LINES = 20_000;
    private static final int CONTEXT_LINES = 3;

    public record Result(List<String> lines, String anchor, boolean reset, int total) {}

    private LogcatTail() {}

    public static Result diff(String dump, String anchor) {
        return diff(dump, anchor, List.of(), Integer.MAX_VALUE);
    }

    /** 唯一定位后从上一行向前续读一页，游标落在实际交付的末行。缺少位置时返回有界快照。 */
    public static Result diff(String dump, String anchor, List<String> before, int pageSize) {
        List<String> all = split(dump);
        if (all.isEmpty() || all.stream().allMatch(String::isBlank)) {
            return new Result(List.of(), anchor, false, 0);
        }
        int page = Math.max(1, pageSize);
        if (anchor == null || anchor.isBlank()) return window(all, page);

        int first = all.indexOf(anchor);
        int last = all.lastIndexOf(anchor);
        int at = first == last ? first : matchContext(all, anchor, before);
        if (at < 0) return window(all, MAX_WINDOW_LINES);
        int start = at + 1;
        if (start == all.size()) return new Result(List.of(), anchor, false, all.size());
        int end = start + Math.min(page, all.size() - start);
        // 换页不落在空续行上，否则下一次会被误识别为首次读取。
        while (end < all.size() && all.get(end - 1).isBlank()) end++;
        List<String> fresh = List.copyOf(all.subList(start, end));
        return new Result(fresh, lastOf(fresh), false, all.size());
    }

    private static Result window(List<String> all, int limit) {
        List<String> tail = List.copyOf(all.subList(Math.max(0, all.size() - limit), all.size()));
        return new Result(tail, lastOf(tail), true, all.size());
    }

    /** 只有前文也匹配且位置唯一才拆出增量。窗口左边界截断的候选同样可能是真锚点。 */
    private static int matchContext(List<String> all, String anchor, List<String> before) {
        if (before == null || before.isEmpty() || before.size() > CONTEXT_LINES) return -1;
        int result = -1;
        for (int i = 0; i < all.size(); i++) {
            if (!anchor.equals(all.get(i))) continue;
            int width = Math.min(i, before.size());
            if (!all.subList(i - width, i).equals(before.subList(before.size() - width, before.size()))) continue;
            if (result >= 0 || width < before.size()) return -1;
            result = i;
        }
        return result;
    }

    /**
     * 按行切分。
     *
     * <p>去掉末尾的空元素：{@code logcat} 输出以换行结尾，直接 {@code split} 会多出一个空行，
     * 那个空行会被当成「一行日志」并顶掉 anchor，下一次轮询就会整段重推一遍。
     * 这是本类里最容易踩、也最难看出来的一处。
     */
    static List<String> split(String dump) {
        List<String> out = new ArrayList<>();
        if (dump == null || dump.isEmpty()) {
            return out;
        }
        // -1 保留末尾空串，好让下面把「末尾连续的空行」一次性削掉
        for (String line : dump.split("\n", -1)) {
            out.add(stripCr(line));
        }
        // 只削**末尾**的空行：日志中间真的可能有空行（多行日志的分隔），不能一并丢掉
        while (!out.isEmpty() && out.get(out.size() - 1).isEmpty()) {
            out.remove(out.size() - 1);
        }
        return out;
    }

    /** 去掉行尾的 \r：adb 在 Windows 上会带回车，带上它会导致下一轮锚点匹配不上。 */
    private static String stripCr(String s) {
        return s.endsWith("\r") ? s.substring(0, s.length() - 1) : s;
    }

    private static String lastOf(List<String> lines) {
        return lines.isEmpty() ? null : lines.get(lines.size() - 1);
    }
}
