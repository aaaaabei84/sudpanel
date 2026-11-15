package com.sudpanel.perf;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import com.sudpanel.config.AppProperties;
import java.lang.reflect.Method;
import java.util.*;
import org.junit.jupiter.api.Test;
class AdversarialReportRegressionTest {
    @Test void CpuOverviewAndAxisUseTheSameSystemUnitAndThreshold() throws Exception {
        var props=mock(AppProperties.class);when(props.perfCpuThreshold()).thenReturn(15.0);
        var service=new PerfReportService(mock(PerfRepository.class),props);
        List<Map<String,Object>> loops=List.of(Map.of("status","OK","loopNo",1,"cpuAvg",80.0,"cpuAvgSys",10.0,"cpuPeak",96.0,"cpuPeakSys",12.0));
        List<Map<String,Object>> checks=List.of(Map.of("checkNo",4,"verdict","PASS"));
        Method overview=PerfReportService.class.getDeclaredMethod("appendStats",StringBuilder.class,List.class,List.class,PerfExecutionPlan.class);overview.setAccessible(true);
        var html=new StringBuilder();overview.invoke(service,html,loops,checks,null);
        assertThat(html.toString()).contains("10.0%","整机阈值 15%","CPU 均值（整机）").doesNotContain("阈值 60%","80.0%");
        Method trend=PerfReportService.class.getDeclaredMethod("appendCpuTrends",StringBuilder.class,List.class,PerfExecutionPlan.class);trend.setAccessible(true);
        var chart=new StringBuilder();trend.invoke(service,chart,List.of(loops.getFirst(),loops.getFirst(),loops.getFirst()),null);
        assertThat(chart.toString()).contains("%</text>").doesNotContain("MB</text>");
    }
}
