package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.*;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.config.AppProperties;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import java.math.BigDecimal;
import java.nio.file.*;
import java.util.*;
import java.util.function.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class VisibilityBatchInterruptionTest {
    @TempDir Path dir;

    @Test void secondGameFailurePreservesFirstGamesPairAndChecksBothRestorations() throws Exception {
        var json = new ObjectMapper();
        var state = new LinkedHashMap<String,Boolean>();
        VisibilityEvidence.FIELDS.forEach(k -> state.put(k, false));
        var changedGame=new java.util.concurrent.atomic.AtomicBoolean();
        var restored = new ArrayList<String>();
        var captures = new ArrayList<String>();
        var jdbc = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dir.resolve("test.db")));
        jdbc.execute("CREATE TABLE walkthrough_run(status TEXT)");
        var props=json.convertValue(Map.of("dbPath",dir.resolve("test.db").toString(),
                "resourceIdFile",dir.resolve("ids.properties").toString()),AppProperties.class);
        var base = new VisibilityDevice.Profile("A","A","test.app","fixture",640,900,
                Map.of("exit",new VisibilityDevice.Point(20,20),"debug",new VisibilityDevice.Point(30,20)),0,0);
        Files.writeString(dir.resolve("ui-visibility.json"),json.writeValueAsString(base));
        var adb=mock(AdbClient.class);
        var service=new VisibilityService(adb,json,props,mock(ObjectProvider.class),jdbc){
            @Override VisibilityDevice createDevice(VisibilityDevice.Profile profile,Path out,Runnable check,Consumer<String> progress){
                var d=spy(super.createDevice(profile,out,check,progress));
                Supplier<JsonNode> config=()->{
                    var obj=json.createObjectNode().put("variant",profile.entryText());
                    if(changedGame.get()&&profile.entryText().equals("B"))obj.put("changedFixture",true);
                    var ui=obj.putObject("ui");state.forEach((k,v)->ui.putObject(k).put("hide",v));return obj;
                };
                doAnswer(x->{
                    Map<String,Boolean> change=x.getArgument(0);
                    var before=new LinkedHashMap<>(state);
                    if(change!=null)state.putAll(change);
                    return before;
                }).when(d).settings(any(),any());
                doReturn(BigDecimal.ONE).when(d).enter();
                doAnswer(x->{if(captures.size()==4)restored.add(profile.entryText());
                    return new VisibilityEvidence.Config(config.get(),"",1,"7");}).when(d).waitConfig(any());
                doAnswer(x->"1.1 7 1 I cfg: onGetGameCfg "+config.get()+"\n").when(d).logs();
                doAnswer(x->{String file=x.getArgument(0);captures.add(file);
                    if(file.equals("g2-join-hidden.png"))throw new IllegalStateException("fixture capture B failure");
                    javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(3,3,java.awt.image.BufferedImage.TYPE_INT_RGB),"png",out.resolve(file).toFile());
                    return javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(8,8,java.awt.image.BufferedImage.TYPE_INT_RGB),"png",out.resolve(file).toFile());}).when(d).capture(anyString());
                doNothing().when(d).hideDebug();doNothing().when(d).scene(anyString(),anyString());
                doNothing().when(d).list();doNothing().when(d).finish();
                return d;
            }
        };
        var scenes=mock(VisibilityScenes.class);
        when(scenes.freezeTogether(any())).thenAnswer(x -> ((Supplier<?>)x.getArgument(0)).get());
        for(long gameId:List.of(1L,2L)){
            String name=gameId==1?"A":"B";
            when(scenes.game(gameId)).thenReturn(new VisibilityScenes.Game(gameId,name,name,"","",null,null,null,null,null));
        }
        ReflectionTestUtils.setField(service,"scenes",scenes);
        try{
            var id=service.start(new VisibilityService.Start("fixture",List.of("join"),null,null,null,List.of(1L,2L))).get("id").asText();
            long deadline=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(12);
            while(service.hasExecutionOwner() && System.nanoTime()<deadline) Thread.sleep(15);
            var done=service.get(id);
            assertThat(done.path("notice").asText()).contains("fixture capture B failure");
            assertThat(done.path("status").asText()).isEqualTo("FAILED");
            assertThat(done.path("results").get(0).path("status").asText()).isEqualTo("CAPTURED");
            assertThat(done.path("results").get(1).path("baseline").isObject()).isTrue();
            assertThat(done.path("results").get(1).path("hidden").isNull()).isTrue();
            assertThat(captures).containsExactly("g1-join-baseline.png","g2-join-baseline.png","g1-join-hidden.png","g2-join-hidden.png");
            assertThat(restored).containsExactly("A","B");
            assertThat(done.path("restoration").asText()).isEqualTo("RESTORED");assertThat(state.values()).containsOnly(false);
            assertThat(done.path("resumeEligible").asBoolean()).isTrue();
            var reviewed=service.review(id,new VisibilityService.Review("g1-join","PASS","kept",done.path("revision").asLong()));
            long revision=reviewed.path("revision").asLong();
            assertThatThrownBy(()->service.resume(id,revision,true,"different-device")).hasMessageContaining("同一设备");
            assertThatThrownBy(()->service.resume(id,revision-1,true,"fixture")).hasMessageContaining("刷新");
            // 游戏标签改动即使不影响此次大厅测试，也不能混用旧快照。
            var originalGame=scenes.game(2);
            when(scenes.game(2)).thenReturn(new VisibilityScenes.Game(2,"B","B","7","another-room",null,null,null,null,null));
            assertThatThrownBy(()->service.resume(id,revision,true,"fixture")).hasMessageContaining("已变化");
            when(scenes.game(2)).thenReturn(originalGame);
            JsonNode firstRow=reviewed.path("results").get(0).deepCopy();
            var kept=reviewed.path("results").get(1).path("baseline").deepCopy();
            changedGame.set(true);
            service.resume(id,revision,true,"fixture");
            var incompatible=finished(service,id);
            assertThat(incompatible.path("notice").asText()).contains("B","完整原配置");
            assertThat(incompatible.path("results").get(0)).isEqualTo(firstRow);
            assertThat(captures).hasSize(4);
            changedGame.set(false);
            service.resume(id,incompatible.path("revision").asLong(),true,"fixture");
            var resumed=finished(service,id);
            assertThat(resumed.path("status").asText()).as(resumed.path("notice").asText()).isEqualTo("COMPLETED");
            assertThat(resumed.path("results").get(0)).isEqualTo(firstRow);
            assertThat(resumed.path("results").get(1).path("baseline")).isEqualTo(kept);
            assertThat(captures).containsExactly("g1-join-baseline.png","g2-join-baseline.png","g1-join-hidden.png","g2-join-hidden.png","a3-g2-join-hidden.png");
            assertThat(resumed.path("previousAttempts").get(0).path("notice").asText()).contains("fixture capture B failure");
            assertThat(resumed.path("previousAttempts").get(1).path("notice").asText()).contains("完整原配置");
            assertThat(resumed.path("resumeEligible").asBoolean()).isFalse();
            verifyNoInteractions(adb);
        }finally{service.shutdown();}
    }
    private JsonNode finished(VisibilityService service,String id) throws Exception {
        long until=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(12);
        while(service.hasExecutionOwner()&&System.nanoTime()<until)Thread.sleep(15);
        assertThat(service.hasExecutionOwner()).isFalse();return service.get(id);
    }
}
