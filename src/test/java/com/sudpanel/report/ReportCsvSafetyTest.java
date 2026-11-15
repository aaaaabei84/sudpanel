package com.sudpanel.report;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import com.sudpanel.runner.RunService;
import java.util.List;
import org.junit.jupiter.api.Test;
class ReportCsvSafetyTest {
    @Test void formulaStringsStayTextAndNumericDurationStaysNumeric() {
        var runs=mock(RunService.class);
        for(String input:List.of("=1+1","+1","-1","@SUM(1,1)"," \t=1+1")) {
            when(runs.storedResults(1L)).thenReturn(List.of(new RunService.StoredResult(1L,1L,"state","point","FAIL","",input,-2L,"now")));
            assertThat(new ReportService(runs).csv(1L)).contains("'"+input).endsWith(",-2\n");
        }
    }
}
