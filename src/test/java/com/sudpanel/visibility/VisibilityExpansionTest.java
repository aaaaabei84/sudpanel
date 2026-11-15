package com.sudpanel.visibility;
import com.fasterxml.jackson.databind.*;
import com.sudpanel.api.*;
import com.sudpanel.perf.*;
import com.sudpanel.config.AppProperties;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class VisibilityExpansionTest {
 @TempDir Path dir;final ObjectMapper json=new ObjectMapper();
 String roster(){return "{\"event\":\"join\",\"mg_id\":{{mg_id}},\"data\":{\"room_id\":\"{{room_id}}\",\"user_infos\":[{\"uid\":\"self\",\"is_ai\":0,\"avatar\":\"keep-self\"},{\"uid\":\"bot\",\"is_ai\":1,\"ai_level\":3,\"avatar\":\"keep-ai\"}]}}";}
 @Test void selfAndPeersAreSeparatedWithoutTouchingOtherTemplateFields()throws Exception{
  var r=VisibilityRoster.split(roster(),"self",null,false);
  assertEquals(List.of("bot"),r.otherUids());assertNull(r.runawayUid());
  var self=json.readTree(ApiJsonTemplate.protect(r.selfBody()).json());var peers=json.readTree(ApiJsonTemplate.protect(r.othersBody()).json());
  assertEquals(1,self.path("data").path("user_infos").size());assertEquals("self",self.at("/data/user_infos/0/uid").asText());
  assertEquals("bot",peers.at("/data/user_infos/0/uid").asText());assertEquals("keep-ai",peers.at("/data/user_infos/0/avatar").asText());
  assertTrue(r.selfBody().contains("{{mg_id}}"));assertTrue(r.othersBody().contains("{{room_id}}"));
 }
 @Test void configuredRunawayUidIsTheAiActuallyAdded()throws Exception{
  var r=VisibilityRoster.split(roster(),"self","night-ai",true);
  assertEquals(List.of("night-ai"),VisibilityRoster.split(roster(),"self","night-ai",false).otherUids());
  assertEquals("night-ai",r.runawayUid());assertEquals(List.of("night-ai"),r.otherUids());
  assertEquals("night-ai",json.readTree(ApiJsonTemplate.protect(r.othersBody()).json()).at("/data/user_infos/0/uid").asText());
  String escaped=VisibilityRoster.escapeBody("{\"event\":\"game_end\",\"mg_id\":{{mg_id}},\"data\":{\"room_id\":\"{{room_id}}\",\"uid\":\"old\"}}",r.runawayUid());
  assertTrue(escaped.contains("night-ai"));assertTrue(escaped.contains("{{mg_id}}"));assertTrue(escaped.contains("game_end"));
 }
 @Test void missingSelfDuplicateUidAndHumanEscapeAreRejected(){
  assertThrows(IllegalArgumentException.class,()->VisibilityRoster.split(roster(),"unknown",null,false));
  assertThrows(IllegalArgumentException.class,()->VisibilityRoster.split(roster().replace("\"bot\"","\"self\""),"self",null,false));
  assertThrows(IllegalArgumentException.class,()->VisibilityRoster.split(roster(),"self","self",true));
  assertThrows(IllegalArgumentException.class,()->VisibilityRoster.split(roster().replace("\"is_ai\":1","\"is_ai\":0"),"self",null,true));
  assertThrows(IllegalArgumentException.class,()->VisibilityRoster.escapeBody("{\"data\":{}}","ai"));
 }
 @Test void dependenciesKeepGameAndLobbyFieldsDistinct(){
  var game=VisibilityEvidence.fieldsFor(List.of("gameHelp"));
  assertTrue(game.containsAll(List.of("game_help_btn","game_setting_btn")));
  var captain=VisibilityEvidence.fieldsFor(List.of("captain"));assertTrue(captain.contains("lobby_players"));
  assertEquals(List.of("version","ping","lobby_players"),VisibilityEvidence.CASES.stream().filter(c->c.id().equals("lobbyInfo")).findFirst().orElseThrow().fields());
  assertFalse(VisibilityEvidence.CASES.stream().anyMatch(c->c.fields().stream().anyMatch(f->Set.of("block_change_seat","game_managed_image","mask").contains(f))));
 }
 @Test void captainChangesReconcileNeighbourEvenWhenItsLoggedValueDidNotChange(){
  var original=Map.of("lobby_player_captain_icon",false,"lobby_player_kickout_icon",false);
  var hidden=Map.of("lobby_player_captain_icon",true,"lobby_player_kickout_icon",false);
  assertEquals(hidden,VisibilityService.settingChanges(original,hidden));
  assertEquals(original,VisibilityService.settingChanges(hidden,original));
  assertTrue(VisibilityService.settingChanges(original,original).isEmpty());
  assertTrue(VisibilityEvidence.fieldsFor(List.of("captain")).contains("lobby_player_kickout_icon"));
 }
 @Test void currentPlayerStateRejectsOldWrongPidAndLaterReversal(){
  String s="100.1 11 1 I x: self mg_common_player_playing {\"isPlaying\":true,\"retCode\":0}\n101.1 11 1 I x: self mg_common_player_playing {\"isPlaying\":false,\"retCode\":0}\n";
  assertFalse(VisibilityEvidence.currentFlag(s,new java.math.BigDecimal("100"),"11","self","mg_common_player_playing","isPlaying"));
  assertNull(VisibilityEvidence.currentValue(s,new java.math.BigDecimal("102"),"11","self","mg_common_player_playing","isPlaying"));
  assertNull(VisibilityEvidence.currentValue(s,new java.math.BigDecimal("100"),"12","self","mg_common_player_playing","isPlaying"));
 }
 @Test void privateCatalogMigrationAndActualWireRosterRemainIsolated()throws Exception{
  var db=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("catalog.db")));var source=new ApiRepository(db);var settings=new PerfRepository(db);
  var files=new ApiFileStore(db,dir.resolve("catalog.db"));var profiles=new ApiHttpProfiles(db,source);
  var props=mock(AppProperties.class);when(props.dbPath()).thenReturn(dir.resolve("catalog.db").toString());
  long group=source.createCaseGroup("示例游戏",1L).id();List<JsonNode> actual=new ArrayList<>();
  var server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
  server.createContext("/",x->{actual.add(json.readTree(x.getRequestBody()));byte[] b="{\"code\":0}".getBytes();x.sendResponseHeaders(200,b.length);x.getResponseBody().write(b);x.close();});server.start();
  try{
   String url="http://127.0.0.1:"+server.getAddress().getPort()+"/";
   for(String name:List.of("批量加入","游戏开始","游戏结束","房间清理","逃跑")){
    String body=name.equals("批量加入")?roster():"{\"event\":\""+name+"\",\"mg_id\":{{mg_id}},\"data\":{\"room_id\":\"{{room_id}}\",\"uid\":\"old\"}}";
    source.createCase(new ApiSpec(null,name,"POST",url,"{}",body,"","200","0",5000,false,true,group,null));
   }
   var perf=new PerfApiCatalog(db,settings,source,files,profiles,props,"");
   var catalog=new VisibilityApiCatalog(db,settings,perf,props,"");
   var selected=catalog.selection();assertNotNull(selected.caseRunaway());assertNull(selected.caseEnd());
   assertNotNull(perf.selection().caseEnd());assertNull(perf.selection().caseRunaway());assertEquals(5,source.listCases().size());assertEquals(4,catalog.repo().listCases().size());
   var originalEscape=source.listCases().stream().filter(c->c.name().equals("逃跑")).findFirst().orElseThrow();
   assertTrue(originalEscape.body().contains("old"));
   new VisibilityApiCatalog(db,settings,perf,props,"");assertEquals(4,catalog.repo().listCases().size());
   var scenes=new VisibilityScenes(db,settings,catalog);
   var game=new VisibilityScenes.Game(1,"fixture","fixture","1234567","local-room","self",1,1,3,null,"unique-ai");
   var input=new VisibilityScenes.Setup(null,null,null,null,null,null,null,true);
   var plans=scenes.prepareAll(game,input,true,false,true,true);var plan=plans.scene();var room=plans.room();
   scenes.send(List.of(room.selfJoin()),plan,()->{},p->{});
   scenes.send(List.of(room.others()),plan,()->{},p->{});
   scenes.send(plan.settle(),plan,()->{},p->{});
   scenes.send(List.of(room.runaway()),plan,()->{},p->{});
   scenes.send(List.of(plan.cleanup()),plan,()->{},p->{});
   assertEquals(5,actual.size());assertEquals("self",actual.get(0).at("/data/user_infos/0/uid").asText());assertEquals(1,actual.get(0).at("/data/user_infos").size());
   assertEquals("unique-ai",actual.get(1).at("/data/user_infos/0/uid").asText());assertEquals("unique-ai",actual.get(3).at("/data/uid").asText());
   assertTrue(actual.stream().allMatch(n->n.path("mg_id").asText().equals("1234567")&&n.at("/data/room_id").asText().equals("local-room")));
   assertEquals(originalEscape.body(),source.getCase(originalEscape.id()).body());
   catalog.saveBinding(selected.groupId(),new ModuleApiCatalog.Binding(selected.caseBatch(),selected.caseStart(),null,selected.caseClear(),null));
   assertDoesNotThrow(catalog::validateSelection);
   assertThrows(IllegalArgumentException.class,()->scenes.prepareAll(game,input,true,false,true,true));
  }finally{server.stop(0);}
 }
}
