package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * 实时监测 → HTML 报告。
 *
 * <p>断言重点不是排版，而是三件会让人误判的事：
 * 1. 必须**自包含**（不能引外部 CSS/JS/图片，导出文件要能离线打开）；
 * 2. 必须带统计与两张曲线（PSS/CPU），否则报告没有信息量；
 * 3. **不能写包名**（导出件可能外传，包名属敏感信息）。
 */
class PerfMonitorHtmlTest {

    private static PerfCollector.Sample sample(long ts, int pssMb, double cpu, int threads) {
        return new PerfCollector.Sample(ts, pssMb * 1024, pssMb * 1024 + 10240, cpu,
                threads, null, null, 8,
                pssMb * 1024 / 4, pssMb * 1024 / 2, 120 * 1024, 40 * 1024, 60 * 1024, 8 * 1024,
                null);
    }

    private static PerfMonitorRecords.Archive archive(List<PerfLiveSamples.Entry> samples) {
        return new PerfMonitorRecords.Archive("sess-1", "SERIAL1234", "com.example.demo",
                250, "2026-11-04T01:00:00Z", "2026-11-04T01:05:00Z", 300_000, samples);
    }

    @Test
    @DisplayName("生成自包含报告：含统计与两张曲线，且不含外部链接与包名")
    void rendersSelfContainedReport() {
        var samples = List.of(
                new PerfLiveSamples.Entry(0, sample(1_762_000_000_000L, 400, 10.0, 80)),
                new PerfLiveSamples.Entry(1, sample(1_762_000_001_000L, 405, 12.0, 81)),
                new PerfLiveSamples.Entry(2, sample(1_762_000_002_000L, 320, 9.0, 81)),   // -21% 骤降
                new PerfLiveSamples.Entry(3, sample(1_762_000_003_000L, 322, 11.0, 82)));
        String html = PerfMonitorHtml.render(archive(samples), "测试游戏");

        assertThat(html).contains("实时性能监测报告");
        assertThat(html).contains("PSS 峰值").contains("CPU 均值")
                .contains("内存分项").contains("Native 堆").contains("分项趋势");
        assertThat(html).contains("测试游戏");
        assertThat(html.split("<svg", -1)).as("三张图：分项趋势 + PSS + CPU").hasSize(4);
        assertThat(html).doesNotContain("http://", "https://", "<link", "src=").as("不得引外部资源");
        assertThat(html).as("悬停所需的内联数据与脚本").contains("data-ts=").contains("data-series=")
                .contains("class='tip'").contains("mousemove");
        assertThat(html).doesNotContain("com.example.demo").as("导出件不得写包名");
        assertThat(html).contains("大幅波动");
        assertThat(html).as("应识别出那次 21% 骤降").containsPattern("-2[01]%");
    }

    @Test
    @DisplayName("空样本：给出明确提示，不抛异常")
    void handlesEmptySamples() {
        String html = PerfMonitorHtml.render(archive(List.of()), null);
        assertThat(html).contains("没有采样点");
        assertThat(html).doesNotContain("<svg");
    }

    @Test
    @DisplayName("样本很多时按步长抽样表格，但统计仍用全量")
    void samplesTableIsDownsampled() {
        var list = new java.util.ArrayList<PerfLiveSamples.Entry>();
        for (int i = 0; i < 1000; i++) {
            list.add(new PerfLiveSamples.Entry(i, sample(1_762_000_000_000L + i * 250L, 300 + i / 10, 20.0, 90)));
        }
        String html = PerfMonitorHtml.render(archive(list), "压测");
        assertThat(html).contains("共 1000 个采样点");
        assertThat(html).as("表格行数应远少于 1000").doesNotContain("<td class='num'>1000<");
    }
}
