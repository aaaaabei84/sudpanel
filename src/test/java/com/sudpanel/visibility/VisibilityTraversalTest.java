package com.sudpanel.visibility;

import com.sudpanel.adb.AdbClient;
import java.nio.file.Path;
import java.util.*;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** 多页原生控件夹具：不连接 ADB，不依赖手机或正式数据库。 */
class VisibilityTraversalTest {
    @org.junit.jupiter.api.Test void readyUsesTheNativePairedButtonRegardlessOfScreenSide() throws Exception {
        String row="<node package='test.game' class='android.widget.Button' enabled='true' clickable='true' text='%s'/>";
        String xml="<hierarchy><node>"+row.formatted("准备")+row.formatted("退出游戏")+"</node><node>"+row.formatted("准备")+"</node></hierarchy>";
        var parser=javax.xml.parsers.DocumentBuilderFactory.newInstance().newDocumentBuilder();
        var doc=parser.parse(new org.xml.sax.InputSource(new java.io.StringReader(xml)));
        assertEquals("准备",VisibilityDevice.nativeReady(doc,"test.game").getAttribute("text"));
        assertNull(VisibilityDevice.nativeReady(doc,"different.game"));
    }
    @TempDir Path temp;
    private static final Consumer<Map<String,Boolean>> NO_CHANGE=m->{};

    @Test void dumpUsesOneGuardedCommandAndRejectsFailedOrMissingFreshOutput() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();driver.dump();
        assertEquals(1,f.commands.size());String command=String.join(" ",f.commands.getFirst());
        assertTrue(command.contains("rm -f /sdcard/sudpanel-visibility.xml && uiautomator dump"));
        assertTrue(command.contains(" >/dev/null && test -s /sdcard/sudpanel-visibility.xml && cat"));
        f.dumpFailure=true;
        assertThrows(IllegalStateException.class,driver::dump); // 即使失败携带旧 XML 也不能解析采用。
        f.dumpFailure=false;f.emptyDump=true;
        assertThrows(IllegalStateException.class,driver::dump);
        assertEquals(Map.of("commands",3L,"dumps",3L,"swipes",0L),driver.metrics());
    }

    @Test void emptyAndInvalidDesiredNeverOpenTheDevice() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();
        assertEquals(Map.of(),driver.settings(Map.of(),NO_CHANGE));
        assertThrows(IllegalArgumentException.class,()->driver.settings(Map.of("unknown",true),NO_CHANGE));
        Map<String,Boolean> invalid=new HashMap<>();invalid.put("join_btn",null);
        assertThrows(IllegalArgumentException.class,()->driver.settings(invalid,NO_CHANGE));
        assertTrue(f.commands.isEmpty());assertEquals(0,f.taps);
    }

    @Test void onlyRequestedFieldIsVisitedAndInitialDocumentsAreReused() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();
        var originals=new ArrayList<Map<String,Boolean>>();
        assertEquals(Map.of("join_btn",false),driver.settings(Map.of("join_btn",true),originals::add));
        assertEquals(List.of(Map.of("join_btn",false)),originals);
        assertTrue(f.actual.get("join_btn"));assertEquals(1,f.radioTaps);assertEquals(0,f.swipes);
        // LIST + CONFIG + 点击后的确认；没有重复的 list/config/settings dump。
        assertEquals(Map.of("commands",6L,"dumps",3L,"swipes",0L),driver.metrics());
    }

    @Test void readsAllOriginalsAndThenUsesVerifiedRouteToDeepStartButton() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();
        Map<String,Boolean> original=driver.settings(null,NO_CHANGE);
        assertEquals(6,original.size());assertTrue(original.values().stream().noneMatch(Boolean::booleanValue));
        assertEquals(0,f.radioTaps);assertEquals(12,f.swipes);
        assertEquals(Map.of("commands",28L,"dumps",14L,"swipes",12L),driver.metrics());
        Map<String,Long> before=driver.metrics();
        assertEquals(Map.of("start_btn",false),driver.settings(Map.of("start_btn",true),NO_CHANGE));
        assertTrue(f.actual.get("start_btn"));assertEquals(12,delta(driver,before,"swipes"));
        assertEquals(5,delta(driver,before,"dumps")); // 原 14 次扫描降到 4 次，再加一次点击后核对。
        assertEquals(20,delta(driver,before,"commands"));
        assertEquals(1,f.radioTaps);
    }

    @Test void changedFirstPageInvalidatesRouteBeforeAnyCachedJump() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();driver.settings(null,NO_CHANGE);
        f.alternateOrigin=true;Map<String,Long> before=driver.metrics();
        driver.settings(Map.of("start_btn",true),NO_CHANGE);
        assertEquals(15,delta(driver,before,"dumps"));assertTrue(f.actual.get("start_btn"));
        assertEquals(1,f.radioTaps);
    }

    @Test void cachedJumpWithFreshVisibleTargetUsesItWithoutReopening() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();driver.settings(null,NO_CHANGE);
        f.jumpOnceAt=4;int opens=f.configOpens;Map<String,Long> before=driver.metrics();
        driver.settings(Map.of("start_btn",true),NO_CHANGE);
        assertEquals(opens+1,f.configOpens);assertEquals(1,f.radioTaps);assertTrue(f.actual.get("start_btn"));
        assertTrue(delta(driver,before,"dumps")<=5);assertEquals(List.of(12),f.radioTapPages);
    }

    @Test void clippedTargetIsNotClickedUntilNextFreshFullyVisiblePage() {
        Fake f=new Fake();f.pages.put(0,List.of(new View("join_btn",825)));f.pages.put(1,List.of(new View("join_btn",160)));
        VisibilityDevice driver=f.driver();driver.settings(Map.of("join_btn",true),NO_CHANGE);
        assertEquals(1,f.swipes);assertEquals(List.of(1),f.radioTapPages);assertTrue(f.actual.get("join_btn"));
    }

    @Test void eachChangedFieldUsesFreshCoordinatesAfterPreviousTap() {
        Fake f=new Fake();f.pages.put(0,List.of(new View("join_btn",120),new View("ready_btn",300)));
        f.moveAfterRadioTap=true;VisibilityDevice driver=f.driver();
        driver.settings(Map.of("join_btn",true,"ready_btn",true),NO_CHANGE);
        assertEquals(2,f.radioTaps);assertTrue(f.actual.get("join_btn"));assertTrue(f.actual.get("ready_btn"));
        assertEquals(4L,driver.metrics().get("dumps"));
    }

    @Test void contradictoryOrMissingCheckedStateNeverTriggersRadioTap() {
        for(String checked:List.of("true","")) {
            Fake f=new Fake();f.badFalseChecked=checked;
            assertThrows(IllegalStateException.class,()->f.driver().settings(Map.of("join_btn",true),NO_CHANGE));
            assertEquals(0,f.radioTaps);
        }
    }

    @Test void rejectedRadioChangeFailsBeforeCommit() {
        Fake f=new Fake();f.ignoreRadioTap=true;
        assertThrows(IllegalStateException.class,()->f.driver().settings(Map.of("join_btn",true),NO_CHANGE));
        assertEquals(0,f.commits);assertFalse(f.actual.get("join_btn"));
    }

    @Test void missingTargetStopsAtBottomWithoutUnboundedFallbackOrClicks() {
        Fake f=new Fake();f.pages.replaceAll((page,views)->List.of());
        VisibilityDevice driver=f.driver();
        var error=assertThrows(IllegalStateException.class,()->driver.settings(Map.of("start_btn",true),NO_CHANGE));
        assertTrue(error.getMessage().contains("start_btn"));assertEquals(14,f.swipes);
        assertEquals(1,f.configOpens);assertEquals(0,f.radioTaps);assertEquals(0,f.commits);
    }

    @Test void disappearedCachedTargetAllowsOnlyOneFullRescan() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();driver.settings(null,NO_CHANGE);
        f.pages.put(12,List.of());int opens=f.configOpens;Map<String,Long> before=driver.metrics();
        assertThrows(IllegalStateException.class,()->driver.settings(Map.of("start_btn",true),NO_CHANGE));
        assertEquals(opens+2,f.configOpens);assertEquals(28,delta(driver,before,"swipes"));
        assertEquals(0,f.radioTaps);assertEquals(0,f.commits);
    }

    @Test void cancellationIsCheckedBetweenEveryCachedSwipe() {
        Fake f=new Fake();VisibilityDevice driver=f.driver();driver.settings(null,NO_CHANGE);
        f.cancelAfterSwipes=f.swipes+3;int oldTaps=f.radioTaps;
        assertThrows(IllegalStateException.class,()->driver.settings(Map.of("start_btn",true),NO_CHANGE));
        assertEquals(f.cancelAfterSwipes,f.swipes);assertEquals(oldTaps,f.radioTaps);
    }

    private static long delta(VisibilityDevice d,Map<String,Long> before,String name){return d.metrics().get(name)-before.get(name);}
    record View(String field,int y) {}
    private class Fake {
        final AdbClient adb=mock(AdbClient.class);
        final Map<String,Boolean> actual=new LinkedHashMap<>(),draft=new LinkedHashMap<>();
        final Map<Integer,List<View>> pages=new HashMap<>();
        final List<List<String>> commands=new ArrayList<>();final List<Integer> radioTapPages=new ArrayList<>();
        boolean config,dumpFailure,emptyDump,alternateOrigin,ignoreRadioTap,moveAfterRadioTap;
        String badFalseChecked;int page,swipes,taps,radioTaps,commits,configOpens,generation,lastDumpGeneration=-1;
        int jumpOnceAt=-1,cancelAfterSwipes=Integer.MAX_VALUE;
        Fake() {
            VisibilityEvidence.FIELDS.forEach(f->actual.put(f,false));
            pages.put(0,List.of(new View("join_btn",120)));pages.put(2,List.of(new View("cancel_join_btn",120)));
            pages.put(4,List.of(new View("ready_btn",120)));pages.put(6,List.of(new View("lobby_setting_btn",120)));
            pages.put(8,List.of(new View("lobby_help_btn",120)));pages.put(12,List.of(new View("start_btn",120)));
            when(adb.raw(anyList())).thenAnswer(call->{
                List<String> args=call.getArgument(0);commands.add(List.copyOf(args));String joined=String.join(" ",args);
                if(joined.contains("uiautomator dump")) {
                    String xml=xml();lastDumpGeneration=generation;
                    return new AdbClient.ExecResult(dumpFailure?1:0,emptyDump?"":xml,dumpFailure?"dump failed":"");
                }
                if(joined.contains("input swipe")) {
                    assertTrue(config);swipes++;page=Math.min(12,page+1);generation++;
                    if(page==jumpOnceAt){page=Math.min(12,page+2);jumpOnceAt=-1;}
                    return new AdbClient.ExecResult(0,"","");
                }
                throw new AssertionError("Unexpected device command: "+joined);
            });
            doAnswer(call->{tap(call.getArgument(1),call.getArgument(2));return null;}).when(adb).tap(anyString(),anyInt(),anyInt());
        }
        VisibilityDevice driver(){return new VisibilityDevice(adb,"fake",new VisibilityDevice.Profile("示例游戏","示例游戏","example.fixture","fake",640,900,Map.of(),0,0),temp,
                ()->{if(swipes>=cancelAfterSwipes)throw new IllegalStateException("cancelled");},s->{});}
        void tap(int x,int y) {
            assertEquals(generation,lastDumpGeneration,"所有点击必须基于最近一次设备动作后的新 XML");taps++;
            if(!config&&x==100&&y==40){config=true;page=0;draft.clear();draft.putAll(actual);configOpens++;generation++;return;}
            if(config&&y==40&&(x==400||x==500)){if(x==500){actual.clear();actual.putAll(draft);commits++;}config=false;generation++;return;}
            assertTrue(config);assertTrue(x==200||x==300);
            View target=views().stream().filter(v->v.y==y).findFirst().orElseThrow(()->new AssertionError("stale or unknown tap: "+x+","+y));
            assertTrue(y-15>=900*.055&&y+15<=900*.92,"边缘不完整控件不得点击");
            radioTaps++;radioTapPages.add(page);if(!ignoreRadioTap)draft.put(target.field,x==200);generation++;
        }
        List<View> views() {
            List<View> views=pages.getOrDefault(page,List.of());
            return moveAfterRadioTap&&radioTaps>0?views.stream().map(v->new View(v.field,v.y+30)).toList():views;
        }
        String xml() {
            StringBuilder s=new StringBuilder("<hierarchy><node package=\"example.fixture\" text=\"\" class=\"root\" bounds=\"[0,0][640,900]\">");
            if(!config)s.append(node("游戏配置","button",100,40,"")).append(node("示例游戏","button",100,100,""));
            else {
                s.append(node("Cancle","button",400,40,"")).append(node("OK","button",500,40,""));
                s.append(node("page-"+page+(alternateOrigin&&page==0?"-changed":""),"text",50,75,""));
                for(View v:views()) {
                    s.append("<node>").append(node(v.field,"text",100,v.y-30,"")).append("</node><node>");
                    s.append(node("hide","text",50,v.y,""));
                    String yes=String.valueOf(draft.get(v.field)),no=String.valueOf(!draft.get(v.field));
                    if(badFalseChecked!=null){yes="true";no=badFalseChecked;}
                    s.append(node("true","android.widget.RadioButton",200,v.y,yes));
                    s.append(node("false","android.widget.RadioButton",300,v.y,no));s.append("</node>");
                }
            }
            return s.append("</node></hierarchy>").toString();
        }
        String node(String text,String type,int x,int y,String checked) {
            return "<node text=\""+text+"\" class=\""+type+"\" checked=\""+checked+"\" bounds=\"["+(x-20)+","+(y-15)+"]["+(x+20)+","+(y+15)+"]\"/>";
        }
    }
}
