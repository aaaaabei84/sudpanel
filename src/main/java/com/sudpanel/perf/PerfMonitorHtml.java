package com.sudpanel.perf;

import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;

/**
 * 实时监测记录 → 自包含 HTML 报告（单文件、无外部依赖、可离线打开）。
 *
 * <p>为什么单独做，而不是复用 {@link PerfReportService}：那是"按 run/game 的跨圈报告"，
 * 数据模型是圈级聚合；实时监测是"单次会话的连续采样流"，没有圈的概念。
 *
 * <p>不写包名：导出文件可能被转给他人，包名属敏感信息，只写"被测应用"。
 *
 * <p>曲线带悬停（2026-11-04 使用者要求）：鼠标移到图上显示该点时间戳与数值。
 * 实现为内联脚本 + 内联数据，仍然没有任何外部资源引用，离线打开可用。
 */
public final class PerfMonitorHtml {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")
            .withZone(ZoneId.systemDefault());
    /** 抽样后的表格行上限：避免几千个采样点把 HTML 撑到几十 MB。 */
    private static final int MAX_ROWS = 200;
    /** 骤降/骤升的判定阈值（相邻采样点 PSS 变化超过该比例）。 */
    private static final double JUMP_RATIO = 0.15;
    /** 图表 viewBox 宽度与内边距（悬停脚本按同一套数值换算鼠标位置）。 */
    private static final int CHART_W = 1000;
    private static final int CHART_PAD = 34;

    private PerfMonitorHtml() {
    }

    /** 一条曲线：标签 + 颜色 + 与时间轴等长的值（缺测写 null）。 */
    private record Series(String label, String color, List<Double> values) {
    }

    public static String render(PerfMonitorRecords.Archive archive, String gameName) {
        List<PerfLiveSamples.Entry> samples = archive == null || archive.samples() == null
                ? List.of() : archive.samples();
        var sb = new StringBuilder(32_768);
        sb.append("<!DOCTYPE html><html lang='zh'><head><meta charset='utf-8'>")
          .append("<meta name='viewport' content='width=device-width,initial-scale=1'>")
          .append("<title>实时性能监测报告</title>")
          .append("<style>")
          .append("body{font:14px/1.6 -apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#1f2328;background:#fff;margin:0;padding:24px 28px}")
          .append("h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:26px 0 10px;padding-bottom:6px;border-bottom:1px solid #d0d7de}")
          .append(".sub{color:#57606a;font-size:12px;margin-bottom:18px}")
          .append("table{border-collapse:collapse;width:100%;font-size:13px}")
          .append("th,td{border:1px solid #d0d7de;padding:6px 9px;text-align:left}th{background:#f6f8fa;font-weight:600}")
          .append("td.num{text-align:right;font-variant-numeric:tabular-nums}")
          .append(".kpi{display:flex;flex-wrap:wrap;gap:10px;margin:10px 0 4px}")
          .append(".kpi div{border:1px solid #d0d7de;border-radius:6px;padding:8px 14px;min-width:120px;background:#f6f8fa}")
          .append(".kpi b{display:block;font-size:18px;margin-top:2px}")
          .append(".warn{color:#bf8700}.bad{color:#cf222e}.ok{color:#1a7f37}")
          .append(".chart{position:relative;margin:6px 0}")
          .append(".chart svg{display:block;width:100%;height:auto;border:1px solid #d0d7de;border-radius:6px;background:#fff}")
          .append(".chart .guide{position:absolute;top:0;bottom:0;width:1px;background:#8c959f;display:none;pointer-events:none}")
          .append(".chart .tip{position:absolute;top:8px;padding:6px 9px;background:#fff;border:1px solid #d0d7de;border-radius:6px;")
          .append("font-size:12px;line-height:1.5;box-shadow:0 3px 10px rgba(0,0,0,.08);display:none;pointer-events:none;white-space:nowrap;z-index:2}")
          .append(".note{color:#57606a;font-size:12px;margin-top:6px}")
          .append("</style></head><body>");

        sb.append("<h1>实时性能监测报告</h1>");
        sb.append("<div class='sub'>")
          .append(esc(gameName == null || gameName.isBlank() ? "被测应用" : gameName))
          .append("　·　设备 ").append(esc(shortDevice(archive.device())))
          .append("　·　采样间隔 ").append(archive.sampleIntervalMs()).append(" ms")
          .append("　·　样本 ").append(samples.size()).append(" 个")
          .append("</div>");

        sb.append("<table><tbody>");
        row(sb, "开始", TS.format(parse(archive.startedAt())));
        row(sb, "结束", TS.format(parse(archive.endedAt())));
        row(sb, "时长", duration(archive.durationMs()));
        row(sb, "样本数", String.valueOf(samples.size()));
        row(sb, "生成时间", TS.format(Instant.now()));
        sb.append("</tbody></table>");

        if (samples.isEmpty()) {
            sb.append("<p class='note bad'>没有采样点，无法生成统计与曲线。</p></body></html>");
            return sb.toString();
        }

        // 时间轴：所有曲线共用，长度与样本数一致
        var tsList = new ArrayList<Long>();
        for (var e : samples) {
            var s = e.sample();
            if (s != null) tsList.add(s.tsMillis());
        }

        // ---- 统计 ----
        var pss = aligned(samples, PerfCollector.Sample::pssKb, 1024.0);
        var cpu = aligned(samples, PerfCollector.Sample::cpuPercent, 1.0);
        var thr = aligned(samples, s -> s.threadCount() == null ? null : s.threadCount().doubleValue(), 1.0);
        var pssV = nonNull(pss);
        var cpuV = nonNull(cpu);
        var thrV = nonNull(thr);
        sb.append("<h2>概览</h2><div class='kpi'>");
        kpi(sb, "PSS 峰值", fmt(max(pssV), "MB"));
        kpi(sb, "PSS 均值", fmt(avg(pssV), "MB"));
        kpi(sb, "PSS 最低", fmt(min(pssV), "MB"));
        kpi(sb, "PSS 波动", fmt(max(pssV) - min(pssV), "MB"));
        kpi(sb, "CPU 均值", fmt(avg(cpuV), "%"));
        kpi(sb, "CPU 峰值", fmt(max(cpuV), "%"));
        kpi(sb, "线程数均值", fmt(avg(thrV), ""));
        sb.append("</div>");

        // ---- 内存分项（回答"涨的是哪一块"）----
        var parts = new LinkedHashMap<String, List<Double>>();
        parts.put("Java 堆", aligned(samples, PerfCollector.Sample::javaHeapKb, 1024.0));
        parts.put("Native 堆", aligned(samples, PerfCollector.Sample::nativeHeapKb, 1024.0));
        parts.put("图形", aligned(samples, PerfCollector.Sample::graphicsKb, 1024.0));
        parts.put("代码", aligned(samples, PerfCollector.Sample::codeKb, 1024.0));
        parts.put("私有其他", aligned(samples, PerfCollector.Sample::privateOtherKb, 1024.0));
        parts.put("系统", aligned(samples, PerfCollector.Sample::systemKb, 1024.0));
        sb.append("<h2>内存分项</h2><table><thead><tr><th>分项</th><th>均值(MB)</th><th>峰值(MB)</th>")
          .append("<th>末值(MB)</th><th>变化(MB)</th></tr></thead><tbody>");
        for (var e : parts.entrySet()) {
            var v = nonNull(e.getValue());
            if (v.isEmpty()) continue;
            double first = v.get(0), last = v.get(v.size() - 1), delta = last - first;
            sb.append("<tr><td>").append(esc(e.getKey())).append("</td>")
              .append("<td class='num'>").append(String.format(Locale.ROOT, "%.0f", avg(v))).append("</td>")
              .append("<td class='num'>").append(String.format(Locale.ROOT, "%.0f", max(v))).append("</td>")
              .append("<td class='num'>").append(String.format(Locale.ROOT, "%.0f", last)).append("</td>")
              .append("<td class='num ").append(delta > 30 ? "bad" : delta < -30 ? "ok" : "").append("'>")
              .append(String.format(Locale.ROOT, "%+.0f", delta)).append("</td></tr>");
        }
        sb.append("</tbody></table>");
        sb.append("<p class='note'>分项来自 dumpsys meminfo 的 App Summary；总 PSS 之外看分项，才能判断是"
                + "引擎/so 层（Native）、虚拟机对象（Java）还是绘制资源（图形）在涨。</p>");

        // ---- 图表（都带悬停时间戳）----
        sb.append("<h2>内存分项趋势（MB）</h2>")
          .append(chart("mem", tsList, List.of(
                  new Series("Native", "#cf222e", parts.get("Native 堆")),
                  new Series("Java", "#0969da", parts.get("Java 堆")),
                  new Series("图形", "#8250df", parts.get("图形"))), "MB"));
        sb.append("<h2>PSS 曲线（MB）</h2>")
          .append(chart("pss", tsList, List.of(new Series("PSS", "#0969da", pss)), "MB"));
        sb.append("<h2>CPU 曲线（%）</h2>")
          .append(chart("cpu", tsList, List.of(new Series("CPU", "#cf222e", cpu)), "%"));
        sb.append("<p class='note'>鼠标移到曲线上可查看该点的时间戳与数值。</p>");

        // ---- 骤降 / 骤升 ----
        var jumps = new ArrayList<String>();
        for (int i = 1; i < pss.size() && jumps.size() < 5; i++) {
            Double prev = pss.get(i - 1), cur = pss.get(i);
            if (prev == null || cur == null || prev <= 0) continue;
            double delta = (cur - prev) / prev;
            if (Math.abs(delta) >= JUMP_RATIO) {
                jumps.add(String.format(Locale.ROOT, "%s：%.0f MB → %.0f MB（%+.0f%%）",
                        TS.format(Instant.ofEpochMilli(tsList.get(i))), prev, cur, delta * 100));
            }
        }
        sb.append("<h2>大幅波动（相邻点变化 ≥ ").append((int) (JUMP_RATIO * 100)).append("%）</h2>");
        if (jumps.isEmpty()) {
            sb.append("<p class='note ok'>未发现相邻采样点之间的剧烈变化。</p>");
        } else {
            sb.append("<ul>");
            for (String j : jumps) sb.append("<li class='warn'>").append(esc(j)).append("</li>");
            sb.append("</ul><p class='note'>骤降多对应场景切换/资源释放，骤升多对应加载/缓存累积；"
                    + "只看单点容易误判，请结合曲线与操作时间对齐。</p>");
        }

        // ---- 采样明细（抽样）----
        int step = Math.max(1, (int) Math.ceil(samples.size() / (double) MAX_ROWS));
        sb.append("<h2>采样明细</h2>");
        if (step > 1) {
            sb.append("<p class='note'>共 ").append(samples.size()).append(" 个采样点，表格每 ")
              .append(step).append(" 个抽 1 个显示；曲线与统计使用全部采样点。</p>");
        }
        sb.append("<table><thead><tr><th>#</th><th>时间</th><th>PSS(MB)</th><th>CPU(%)</th>")
          .append("<th>线程</th><th>Native(MB)</th><th>Java(MB)</th><th>图形(MB)</th></tr></thead><tbody>");
        for (int i = 0; i < samples.size(); i += step) {
            var e = samples.get(i);
            var s = e.sample();
            if (s == null) continue;
            sb.append("<tr><td class='num'>").append(e.index() + 1).append("</td>")
              .append("<td>").append(TS.format(Instant.ofEpochMilli(s.tsMillis()))).append("</td>")
              .append("<td class='num'>").append(s.pssKb() == null ? "—" : String.valueOf(s.pssKb() / 1024)).append("</td>")
              .append("<td class='num'>").append(s.cpuPercent() == null ? "—" : String.format(Locale.ROOT, "%.1f", s.cpuPercent())).append("</td>")
              .append("<td class='num'>").append(s.threadCount() == null ? "—" : String.valueOf(s.threadCount())).append("</td>")
              .append("<td class='num'>").append(s.nativeHeapKb() == null ? "—" : String.valueOf(s.nativeHeapKb() / 1024)).append("</td>")
              .append("<td class='num'>").append(s.javaHeapKb() == null ? "—" : String.valueOf(s.javaHeapKb() / 1024)).append("</td>")
              .append("<td class='num'>").append(s.graphicsKb() == null ? "—" : String.valueOf(s.graphicsKb() / 1024)).append("</td></tr>");
        }
        sb.append("</tbody></table>");
        sb.append("<p class='note'>口径：PSS 取自 dumpsys meminfo 的 TOTAL PSS；CPU 为单核口径（占满一个核 = 100%），"
                + "可除以在线核数换算整机占比。数据来源为设备 /proc 与 dumpsys，采集过程只读。</p>");

        sb.append(HOVER_SCRIPT);
        sb.append(PerfTimelineReport.threads(archive.threadEvidence(),archive.packageName()));
        sb.append("</body></html>");
        return sb.toString();
    }

    // ---------- 图表 ----------

    /**
     * 一张带悬停的折线图：SVG 只画线，数据以 data-* 挂在容器上，由内联脚本读出来算最近点。
     * 同一份数据既能画图又能悬停，不必在 HTML 里塞两份序列化结果。
     */
    private static String chart(String id, List<Long> ts, List<Series> series, String unit) {
        boolean allEmpty = series.stream().allMatch(s -> nonNull(s.values()).isEmpty());
        if (allEmpty) return "<p class='note'>无数据</p>";
        double min = Double.MAX_VALUE, max = -Double.MAX_VALUE;
        for (var s : series) {
            var v = nonNull(s.values());
            if (v.isEmpty()) continue;
            min = Math.min(min, min(v));
            max = Math.max(max, max(v));
        }
        if (max - min < 1e-9) max = min + 1;
        int h = 240, pad = CHART_PAD, w = CHART_W;
        var sb = new StringBuilder(4096);
        sb.append("<div class='chart' data-id='").append(id).append("' data-unit='").append(esc(unit))
          .append("' data-ts='").append(json(ts)).append("' data-series='").append(jsonSeries(series)).append("'>");
        sb.append("<div class='guide'></div><div class='tip'></div>");
        sb.append("<svg viewBox='0 0 ").append(w).append(" ").append(h).append("' role='img'>");
        // 横轴只标开始与结束（2026-11-04 使用者要求），中间由悬停给出"开始后 X 分 Y 秒"
        if (!ts.isEmpty()) {
            sb.append("<text x='").append(pad).append("' y='").append(h - 10)
              .append("' font-size='11' fill='#57606a'>").append(esc(shortTime(ts.get(0)))).append("</text>");
            sb.append("<text x='").append(w - pad).append("' y='").append(h - 10)
              .append("' font-size='11' fill='#57606a' text-anchor='end'>").append(esc(shortTime(ts.get(ts.size() - 1)))).append("</text>");
        }
        int si = 0;
        for (var s : series) {
            var v = s.values();
            if (v.isEmpty()) { si++; continue; }
            var pts = new StringBuilder();
            int n = v.size();
            for (int i = 0; i < n; i++) {
                Double val = v.get(i);
                if (val == null) continue;
                double x = pad + (w - 2.0 * pad) * (n == 1 ? 0 : i / (double) (n - 1));
                double y = h - pad - (h - 2.0 * pad) * ((val - min) / (max - min));
                pts.append(String.format(Locale.ROOT, "%.1f,%.1f ", x, y));
            }
            sb.append("<polyline fill='none' stroke='").append(s.color())
              .append("' stroke-width='1.5' points='").append(pts.toString().trim()).append("'/>");
            sb.append("<text x='").append(pad + si * 92).append("' y='14' font-size='12' fill='")
              .append(s.color()).append("'>").append(esc(s.label())).append("</text>");
            si++;
        }
        sb.append("<text x='").append(pad).append("' y='").append(h - 26)
          .append("' font-size='12' fill='#57606a'>").append(String.format(Locale.ROOT, "%.0f-%.0f %s", min, max, unit)).append("</text>");
        sb.append("</svg></div>");
        return sb.toString();
    }

    /** 悬停脚本：内联、无外部依赖；按鼠标 x 换算最近采样点，显示时间戳与该点各序列值。 */
    private static final String HOVER_SCRIPT = """
            <script>
            (function(){
              var PAD=__PAD__,W=__W__;
              function two(n){return n<10?'0'+n:''+n;}
              function rel(base,ms){var s=Math.max(0,Math.round((ms-base)/1000));return '开始后 '+Math.floor(s/60)+' 分 '+(s%60)+' 秒';}
              document.querySelectorAll('.chart').forEach(function(el){
                var ts=JSON.parse(el.dataset.ts||'[]'), ss=JSON.parse(el.dataset.series||'[]');
                if(!ts.length) return;
                var svg=el.querySelector('svg'), tip=el.querySelector('.tip'), guide=el.querySelector('.guide');
                el.addEventListener('mousemove',function(ev){
                  var r=svg.getBoundingClientRect();
                  var vx=(ev.clientX-r.left)/r.width*W;
                  var t=Math.max(0,Math.min(1,(vx-PAD)/(W-2*PAD)));
                  var i=Math.round(t*(ts.length-1));
                  var px=(PAD+(W-2*PAD)*(ts.length===1?0:i/(ts.length-1)))/W*r.width;
                  guide.style.left=px+'px'; guide.style.display='block';
                  var head='<b>'+rel(ts[0],ts[i])+'</b>', body='';
                  ss.forEach(function(s){
                    var v=s.v[i];
                    if(v===null||v===undefined) return;
                    body+='<br><span style="color:'+s.c+'">'+s.l+'</span> '+v.toFixed(1)+' '+el.dataset.unit;
                  });
                  tip.innerHTML=head+body;
                  tip.style.display='block';
                  var left=px+12; if(left+190>r.width) left=Math.max(0,px-190);
                  tip.style.left=left+'px';
                });
                el.addEventListener('mouseleave',function(){tip.style.display='none';guide.style.display='none';});
              });
            })();
            </script>
            """.replace("__PAD__", String.valueOf(CHART_PAD))
                    .replace("__W__", String.valueOf(CHART_W));

    // ---------- 序列与统计工具 ----------

    /** 与时间轴等长的数值序列（缺测保留 null，保证下标对齐）。按 divisor 换算单位。 */
    private static List<Double> aligned(List<PerfLiveSamples.Entry> samples,
                                        java.util.function.Function<PerfCollector.Sample, ? extends Number> pick,
                                        double divisor) {
        var out = new ArrayList<Double>();
        for (var e : samples) {
            var s = e.sample();
            if (s == null) continue;
            Number v = pick.apply(s);
            out.add(v == null ? null : v.doubleValue() / divisor);
        }
        return out;
    }

    private static List<Double> nonNull(List<Double> v) {
        var out = new ArrayList<Double>();
        for (Double d : v) if (d != null) out.add(d);
        return out;
    }

    private static String json(List<Long> ts) {
        var sb = new StringBuilder("[");
        for (int i = 0; i < ts.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(ts.get(i));
        }
        return sb.append(']').toString();
    }

    private static String jsonSeries(List<Series> series) {
        var sb = new StringBuilder("[");
        for (int si = 0; si < series.size(); si++) {
            var s = series.get(si);
            if (si > 0) sb.append(',');
            sb.append("{\"l\":\"").append(esc(s.label())).append("\",\"c\":\"").append(esc(s.color())).append("\",\"v\":[");
            for (int i = 0; i < s.values().size(); i++) {
                if (i > 0) sb.append(',');
                Double d = s.values().get(i);
                sb.append(d == null ? "null" : String.format(Locale.ROOT, "%.1f", d));
            }
            sb.append("]}");
        }
        return sb.append(']').toString();
    }

    // ---------- 文本工具 ----------

    private static void row(StringBuilder sb, String k, String v) {
        sb.append("<tr><th style='width:120px'>").append(esc(k)).append("</th><td>").append(esc(v)).append("</td></tr>");
    }

    private static void kpi(StringBuilder sb, String label, String value) {
        sb.append("<div>").append(esc(label)).append("<b>").append(esc(value)).append("</b></div>");
    }

    private static Instant parse(String iso) {
        try { return iso == null ? Instant.EPOCH : Instant.parse(iso); } catch (Exception e) { return Instant.EPOCH; }
    }

    /** 横轴标注只显示时分秒，省空间。 */
    private static String shortTime(long ms) {
        var t = TS.format(Instant.ofEpochMilli(ms));
        return t.length() >= 19 ? t.substring(11) : t;
    }

    private static String duration(long ms) {
        if (ms <= 0) return "—";
        long s = ms / 1000;
        return String.format(Locale.ROOT, "%d 分 %d 秒", s / 60, s % 60);
    }

    private static String shortDevice(String serial) {
        if (serial == null || serial.isBlank()) return "—";
        return serial.length() <= 4 ? serial : "…" + serial.substring(serial.length() - 4);
    }

    private static double min(List<Double> v) { return v.stream().mapToDouble(Double::doubleValue).min().orElse(0); }
    private static double max(List<Double> v) { return v.stream().mapToDouble(Double::doubleValue).max().orElse(0); }
    private static double avg(List<Double> v) { return v.stream().mapToDouble(Double::doubleValue).average().orElse(0); }

    private static String fmt(double v, String unit) {
        if (v == 0) return "—";
        return unit.isEmpty() ? String.format(Locale.ROOT, "%.0f", v) : String.format(Locale.ROOT, "%.0f %s", v, unit);
    }

    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&#39;");
    }
}
