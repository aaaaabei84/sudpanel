package com.sudpanel.walkthrough;

import com.sudpanel.locator.UiStateReader;
import com.sudpanel.locator.UiStateReader.*;
import org.junit.jupiter.api.Test;
import java.util.List;
import static org.assertj.core.api.Assertions.*;

class UiActionFlowTest {
    @org.junit.jupiter.api.Test void crossSiteOrReboundDeviceReadIsRejectedBeforeAnyAdb(){
        var service=org.mockito.Mockito.mock(UiActionService.class);
        var controller=new UiActionController(service);
        var request=new org.springframework.mock.web.MockHttpServletRequest("POST","/api/logcat/actions/inspect");
        request.setRemoteAddr("127.0.0.1");request.setServerName("outside.invalid");
        assertThatThrownBy(()->controller.inspect(new UiActionController.DeviceRequest("fixture"),request))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        request.setServerName("localhost");request.addHeader("Origin","http://outside.invalid");
        assertThatThrownBy(()->controller.inspect(new UiActionController.DeviceRequest("fixture"),request))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        org.mockito.Mockito.verifyNoInteractions(service);
    }
    UiStateReader reader=new UiStateReader();
    private List<UiState> tree(int x,String checked){
        return reader.page("<hierarchy><node package='test.app' resource-id='test.app:id/toggle' text='开关' class='CheckBox' checked='"+checked+"' bounds='["+x+",10]["+(x+30)+",40]'/></hierarchy>","test.app");
    }
    @Test void sameSelectorTwoLayoutsAndStateCheck(){
        var t=new UiActionService.Target(Selector.byResourceId("test.app:id/toggle"),null);
        var expect=new UiActionService.Expect(t,"checked","toggle");
        for(int x:List.of(120,520)){
            var before=UiActionService.locate(tree(x,"false"),t);
            assertThat(before.center()).containsExactly(x+15,25);
            assertThat(UiActionService.verdict(expect,before,UiActionService.locate(tree(x,"true"),t))).isEqualTo("PASS");
            assertThat(UiActionService.verdict(expect,before,before)).isEqualTo("MISMATCH");
            assertThat(UiActionService.verdict(expect,before,UiActionService.locate(tree(x,"unknown"),t))).isEqualTo("UNKNOWN");
            assertThat(UiActionService.verdict(expect,before,null)).isEqualTo("NOT_FOUND");
            assertThatThrownBy(()->UiActionService.locate(List.of(before,before),t)).hasMessageContaining("多个");
        }
    }
    @Test void logTimingSeparatesEarlyInWindowLateMissingWrongCountAndOtherProcess(){
        long at=1_800_000_000_000_000L;
        var rule=new ActionTiming.Rule("ready","code=0",1,1500,2000,3000);
        String row=" 42 1 I Example: ready code=0";
        assertThat(ActionTiming.judge(rule,"1799999999.500000"+row,at,42).state()).isEqualTo("EARLY");
        assertThat(ActionTiming.judge(rule,"1800000002.000000"+row,at,42).state()).isEqualTo("PASS");
        assertThat(ActionTiming.judge(rule,"1800000002.000001"+row,at,42).state()).isEqualTo("LATE");
        assertThat(ActionTiming.judge(rule,"1800000001.000000"+row,at,51).state()).isEqualTo("MISSING");
        assertThat(ActionTiming.judge(rule,("1800000001.000000"+row+"\n").repeat(2),at,42).state()).isEqualTo("COUNT_MISMATCH");
        assertThat(ActionTiming.judge(rule,"bad clock",at,42).state()).isEqualTo("UNKNOWN");
    }
}
