package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.api.*;
import com.sudpanel.config.AppProperties;
import com.sudpanel.perf.*;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class VisibilitySeatActionTest {
    @TempDir Path dir;
    final ObjectMapper json = new ObjectMapper();

    @Test void actionsUseOnlySelectedGameAndSelfAndKeepEditableTemplatesFrozen() throws Exception {
        var dbFile = dir.resolve("fixture.db");
        var db = new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:" + dbFile));
        var source = new ApiRepository(db);
        var settings = new PerfRepository(db);
        var props = mock(AppProperties.class);
        when(props.dbPath()).thenReturn(dbFile.toString());
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        List<JsonNode> wire = Collections.synchronizedList(new ArrayList<>());
        server.createContext("/", exchange -> {
            wire.add(json.readTree(exchange.getRequestBody()));
            byte[] bytes = "{\"code\":0}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        try {
            String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/";
            long group = source.createCaseGroup("fixture", 1L).id();
            for (String[] item : new String[][]{
                    {"批量加入", "user_in_batch", "{\"room_id\":\"old-room\",\"user_infos\":[{\"uid\":\"old-self\",\"is_ai\":0,\"is_ready\":true}]}"},
                    {"游戏开始","game_start","{\"room_id\":\"old-room\"}"},
                    {"游戏结束","game_end","{\"room_id\":\"old-room\"}"},
                    {"房间清理","room_clear","{\"room_id\":\"old-room\"}"},
                    {"mock-ready","user_ready","{\"uid\":\"old-self\",\"is_ready\":true}"},
                    {"mock-leave","user_out","{\"uid\":\"old-self\",\"is_cancel_ready\":true}"} }) {
                String body = "{\"event\":\"" + item[1] + "\",\"mg_id\":987654,\"data\":" + item[2] + "}";
                source.createCase(new ApiSpec(null,item[0],"POST",url,"{}",body,"","200","0",3000,false,true,group,null));
            }
            var perf = new PerfApiCatalog(db,settings,source,new ApiFileStore(db,dbFile),new ApiHttpProfiles(db,source),props,"");
            var catalog = new VisibilityApiCatalog(db,settings,perf,props,"");
            var selection = catalog.selection();
            assertNotNull(selection.caseLeave());
            assertNotNull(selection.caseReady());
            assertNotNull(selection.caseCancelReady());
            assertNull(perf.selection().caseReady());
            int originalCount=catalog.repo().listCases().size();
            assertEquals(originalCount,new VisibilityApiCatalog(db,settings,perf,props,"").repo().listCases().size());

            var scenes = new VisibilityScenes(db,settings,catalog);
            var setup = new VisibilityScenes.Setup(null,null,null,null,null,null,null,true);
            var a = new VisibilityScenes.Game(1,"A","A","123","room-A","self-A",1,0,1,null);
            var b = new VisibilityScenes.Game(2,"B","B","456","room-B","self-B",1,0,1,null);
            var plans = scenes.freezeTogether(() -> List.of(scenes.prepareAll(a,setup,false,false,true,false,true,true),
                    scenes.prepareAll(b,setup,false,false,true,false,true,true)));
            catalog.deleteCase(selection.caseCancelReady());
            assertThrows(IllegalArgumentException.class, () -> scenes.prepareAll(a,setup,false,false,true,false,true,true));
            for(var plan:plans){
                var room=plan.room();
                scenes.send(List.of(room.seatJoin(),room.ready(),room.cancelReady(),room.leave(),plan.scene().cleanup()),
                        plan.scene(),()->{},ignored->{});
            }
            assertEquals(10,wire.size());
            for(int i=0;i<2;i++) {
                var game=List.of(a,b).get(i);
                var rows=wire.subList(i*5,(i+1)*5);
                assertEquals(List.of("user_in_batch","user_ready","user_ready","user_out","room_clear"),
                        rows.stream().map(n->n.path("event").asText()).toList());
                for(var row:rows)assertEquals(game.mgid(),row.path("mg_id").asText());
                assertEquals(game.roomId(),rows.get(0).at("/data/room_id").asText());
                assertEquals(game.roomId(),rows.get(4).at("/data/room_id").asText());
                assertEquals(game.machineUid(),rows.get(0).at("/data/user_infos/0/uid").asText());
                assertFalse(rows.get(0).at("/data/user_infos/0/is_ready").asBoolean(true));
                for(var action:rows.subList(1,4))assertEquals(game.machineUid(),action.at("/data/uid").asText());
                assertTrue(rows.get(1).at("/data/is_ready").booleanValue());
                assertFalse(rows.get(2).at("/data/is_ready").asBoolean(true));
            }
            assertEquals(6,source.listCases().size());
            assertTrue(catalog.repo().getCase(selection.caseBatch()).body().contains("old-room"));
        } finally { server.stop(0); }
    }
}
