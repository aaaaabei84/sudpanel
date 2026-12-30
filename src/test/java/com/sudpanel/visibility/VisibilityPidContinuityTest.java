package com.sudpanel.visibility;

import com.sudpanel.adb.AdbClient;
import org.junit.jupiter.api.Test;
import java.nio.file.Path;
import java.util.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.mockito.ArgumentMatchers.*;

class VisibilityPidContinuityTest {
    private static final class Fixture {
        final AdbClient adb=mock(AdbClient.class);
        final VisibilityDevice device;
        int logReads, probes;
        final List<String> events=new ArrayList<>();
        boolean focused=true;
        boolean changeBootOnRecheck;
        String birthTicks="900";
        Fixture(String... answers){
            var p=new VisibilityDevice.Profile("demo","demo","example.test","fixture",640,900,Map.of(),0,0);
            device=new VisibilityDevice(adb,"fixture",p,Path.of("."),()->{},ignored->{});
            var replies=new ArrayDeque<>(List.of(answers));
            when(adb.raw(anyList())).thenAnswer(inv->{List<String> args=inv.getArgument(0);
                if(args.contains("pidof")){
                    probes++; String next=replies.remove();
                    events.add("pid:"+next);
                    return new AdbClient.ExecResult(next.equals("-")?1:0,next.equals("-")?"":next,"");
                }
                String out;
                if(args.contains("logcat")){logReads++;events.add("logs:"+args.get(args.indexOf("--pid")+1));out="";}
                else if(args.contains("window")){events.add("focus");out=focused?"mCurrentFocus=Window{a example.test/Main}":"mCurrentFocus=Window{a example.other/Main}";}
                else if(args.getLast().contains("CLK_TCK")){
                    events.add("birth");
                    out="7 (game (main)) S "+"0 ".repeat(18)+birthTicks+" 0\n100\n";
                } else out="1000.000000\n10.00 0.00\n"+(changeBootOnRecheck&&probes>=3?"new-boot":"original-boot")+"\n";
                return new AdbClient.ExecResult(0,out,"");
            });
        }
    }

    @Test void transientEmptyNeedsSamePidForegroundAndAnOlderStartTime(){
        var f=new Fixture("7","-","","7");f.device.logs();f.device.logs();
        assertThat(f.probes).isEqualTo(4);assertThat(f.logReads).isEqualTo(2);
        var recycled=new Fixture("7","","7");recycled.birthTicks="1000";recycled.device.logs();
        assertThatThrownBy(recycled.device::logs).hasMessageContaining("无法证明");assertThat(recycled.logReads).isOne();
        var bg=new Fixture("7","","7");bg.focused=false;bg.device.logs();
        assertThatThrownBy(bg.device::logs).hasMessageContaining("前台");assertThat(bg.logReads).isOne();
    }
    @Test void neverAcceptsReplacementMultipleMissingOrMalformedPids(){
        var changed=new Fixture("7","","8");changed.device.logs();
        assertThatThrownBy(changed.device::logs).hasMessageContaining("已更换");assertThat(changed.logReads).isOne();
        var multi=new Fixture("7","8 7","7 8","7 8");multi.device.logs();
        assertThatThrownBy(multi.device::logs).hasMessageContaining("多个 PID");assertThat(multi.probes).isEqualTo(4);assertThat(multi.logReads).isOne();
        var absent=new Fixture("7","","-","");absent.device.logs();
        assertThatThrownBy(absent.device::logs).hasMessageContaining("连续三次为空");assertThat(absent.probes).isEqualTo(4);
        var initial=new Fixture("");
        assertThatThrownBy(initial.device::logs).hasMessageContaining("尚未绑定");assertThat(initial.probes).isOne();
        var malformed=new Fixture("7?");assertThatThrownBy(malformed.device::logs).hasMessageContaining("格式异常");
    }

    @Test void transientMultipleResolvesOnlyToThePreviouslyVerifiedProcess(){
        var ok=new Fixture("7","8 7","","7");
        ok.device.logs();ok.device.logs();
        assertThat(ok.events).containsExactly("pid:7","logs:7","pid:8 7","pid:","pid:7","focus","birth","logs:7");
        var initial=new Fixture("7 8");assertThatThrownBy(initial.device::logs).hasMessageContaining("尚未绑定");
        assertThat(initial.probes).isOne();assertThat(initial.logReads).isZero();
        var changed=new Fixture("7","7 8","8","7");changed.device.logs();
        assertThatThrownBy(changed.device::logs).hasMessageContaining("已更换");assertThat(changed.probes).isEqualTo(3);assertThat(changed.logReads).isOne();
        var recycled=new Fixture("7","7 8","7");recycled.birthTicks="1000";recycled.device.logs();
        assertThatThrownBy(recycled.device::logs).hasMessageContaining("无法证明");assertThat(recycled.logReads).isOne();
        var clock=new Fixture("7","8 7","7");clock.changeBootOnRecheck=true;clock.device.logs();
        assertThatThrownBy(clock.device::logs).hasMessageContaining("时钟");assertThat(clock.logReads).isOne();
        var bg=new Fixture("7","7 8","7");bg.focused=false;bg.device.logs();
        assertThatThrownBy(bg.device::logs).hasMessageContaining("前台");assertThat(bg.logReads).isOne();
    }
}
