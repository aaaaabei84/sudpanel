package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.api.*;
import com.sudpanel.perf.PerfRepository;
import com.sun.net.httpserver.HttpServer;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import static org.assertj.core.api.Assertions.*;

class VisibilitySceneFlowTest {
    @TempDir Path dir;
    @Test void boundCasesUseSelectedGameAndRoomAndCheckActualCleanup() throws Exception {
        var jdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("scene.db")));
        var perf=new PerfRepository(jdbc);var api=new ApiRepository(jdbc);var runner=new ApiRunner(api,new CodeDictionary(api),"");
        var scenes=new VisibilityScenes(jdbc,perf,runner,api);var json=new ObjectMapper();
        long game=perf.upsertGame("fixture","fixture");scenes.save(game,"12345678901234567890");
        var actual=new AtomicReference<>("EMPTY");var calls=new ArrayList<String>();
        var server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.createContext("/",exchange->{
            var input=json.readTree(exchange.getRequestBody());String action=exchange.getRequestURI().getPath();
            boolean bound="12345678901234567890".equals(input.path("mg_id").asText()) && "local-test-room".equals(input.path("room_id").asText());
            if(bound){calls.add(action);if(action.equals("/prepare"))actual.set("ROOM");if(action.equals("/settle"))actual.set("SETTLED");if(action.equals("/cleanup"))actual.set("EMPTY");}
            byte[] body=json.writeValueAsBytes(Map.of("ret_code",bound?0:100500,"data",Map.of("room_state",actual.get())));
            exchange.sendResponseHeaders(200,body.length);exchange.getResponseBody().write(body);exchange.close();
        });server.start();
        try{
            List<Long> ids=new ArrayList<>();
            for(String step:List.of("prepare","settle","cleanup","check")){
                String asserts=step.equals("check")?"[{\"path\":\"data.room_state\",\"op\":\"equals\",\"expect\":\"EMPTY\"}]":null;
                var spec=api.createCase(new ApiSpec(null,step,"POST","http://127.0.0.1:"+server.getAddress().getPort()+"/"+step,
                        "{}","{\"mg_id\":\"{{mg_id}}\",\"room_id\":\"{{room_id}}\"}","","200","0",3000,false,true,null,asserts));
                ids.add(spec.id());
            }
            Long env=jdbc.queryForObject("SELECT MIN(id) FROM api_env",Long.class);
            var config=new VisibilityScenes.Setup(env,"local-test-room","teammate",List.of(ids.get(0)),List.of(ids.get(1)),ids.get(2),ids.get(3),true);
            var plan=scenes.prepare(scenes.game(game),config,true,true);
            scenes.send(plan.prepare(),plan,()->{},s->{});scenes.send(plan.settle(),plan,()->{},s->{});
            scenes.send(List.of(plan.cleanup()),plan,()->{},s->{});
            assertThat(calls).containsExactly("/prepare","/cleanup");
            assertThat(actual.get()).isEqualTo("EMPTY");
        }finally{server.stop(0);}
    }
    @Test void nonHostAndSettlementRequireCurrentPlayerEventAndEntryTime(){
        String captain="100.123 11 7 I Test: other mg_common_player_captain {\"isCaptain\":true,\"retCode\":0}";
        assertThat(VisibilityEvidence.currentFlag(captain,BigDecimal.valueOf(100),"11","other","mg_common_player_captain","isCaptain")).isTrue();
        assertThat(VisibilityEvidence.currentFlag(captain,BigDecimal.valueOf(100),"11","self","mg_common_player_captain","isCaptain")).isFalse();
        String settle="101.000 11 7 I Test: mg_common_game_settle {\"results\":[{\"uid\":\"self\"}]}";
        assertThat(VisibilityEvidence.settled(settle,BigDecimal.valueOf(102),"11")).isFalse();
        assertThat(VisibilityEvidence.settled(settle,BigDecimal.valueOf(100),"12")).isFalse();
        assertThat(VisibilityEvidence.settled(settle,BigDecimal.valueOf(100),"11")).isTrue();
    }
}
