package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.*;
import java.math.BigDecimal;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class VisibilityEvidenceTest {
    private static final ObjectMapper JSON=new ObjectMapper();
    private static String line(String time,String pid,String message){return time+" "+pid+" 7 I Test: "+message+"\n";}
    private static String cfg(boolean hidden){return "{\"ui\":{\"join_btn\":{\"hide\":"+hidden+"}}}";}
    private static String pair(String time,String pid,String payload){return line(time,pid,"onGetGameCfg")+line(time,pid,"getGameCfg success "+payload);}
    @Test void oldMarkerAndOldPayloadDoNotProveNewEntry(){assertNull(VisibilityEvidence.config(pair("100.0","11",cfg(false)),new BigDecimal("101")));assertNull(VisibilityEvidence.config(line("100.0","11","onGetGameCfg")+line("101.0","11","getGameCfg success "+cfg(false)),new BigDecimal("101")));}
    @Test void callbackAndPayloadAreCorrelatedByProcessAndDeadline(){assertNull(VisibilityEvidence.config(line("100.0","11","onGetGameCfg")+line("101.0","12","getGameCfg success "+cfg(false)),new BigDecimal("100")));assertNull(VisibilityEvidence.config(line("100.0","11","onGetGameCfg")+line("111.0","11","getGameCfg success "+cfg(false)),new BigDecimal("100")));}
    @Test void sameRepeatedConfigurationIsRetained(){var result=VisibilityEvidence.config(pair("100.0","11",cfg(false))+pair("102.0","11",cfg(false)),new BigDecimal("100"));assertNotNull(result);assertEquals(2,result.copies());assertFalse(result.value().path("ui").path("join_btn").path("hide").booleanValue());}
    @Test void conflictingConfigurationDoesNotPickLastValue(){assertThrows(IllegalStateException.class,()->VisibilityEvidence.config(pair("100.0","11",cfg(false))+pair("102.0","11",cfg(true)),new BigDecimal("100")));}
    @Test void truncatedDuplicateAndTrailingJsonAreRejected(){for(String payload:List.of("{\"ui\":{", "{\"ui\":{},\"ui\":{}}",cfg(false)+" {}"))assertThrows(IllegalStateException.class,()->VisibilityEvidence.config(pair("100.0","11",payload),new BigDecimal("100")));}
    @Test void emptyConfigurationIsNotAccepted(){assertThrows(IllegalStateException.class,()->VisibilityEvidence.config(pair("100.0","11","{}"),new BigDecimal("100")));}
    @Test void inlineConfigurationCanBeRead(){var r=VisibilityEvidence.config(line("100.000003","11","onGetGameCfg "+cfg(true)),new BigDecimal("100.000002"));assertNotNull(r);assertEquals(1,r.copies());}
    @Test void missingOrStringBooleanIsNotDefaulted(){assertThrows(IllegalStateException.class,()->VisibilityEvidence.targetValues(JSON.readTree(cfg(false))));assertThrows(IllegalStateException.class,()->VisibilityEvidence.targetValues(JSON.readTree(cfg(false).replace("false","\"false\""))));}
    @Test void fullConfigurationComparisonDetectsUnrelatedChanges()throws Exception {
        var original=JSON.readTree("{\"ui\":{\"join_btn\":{\"hide\":false,\"custom\":false}},\"volume\":100}");
        var actual=JSON.readTree("{\"ui\":{\"join_btn\":{\"hide\":true,\"custom\":false}},\"volume\":100}");
        assertTrue(VisibilityEvidence.compare(actual,original,Map.of("join_btn",true)).isEmpty());
        ((com.fasterxml.jackson.databind.node.ObjectNode)actual).put("volume",0);assertFalse(VisibilityEvidence.compare(actual,original,Map.of("join_btn",true)).isEmpty());
        assertFalse(VisibilityEvidence.compare(original,original,Map.of("join_btn",true)).isEmpty());
    }
    @Test void sceneRequiresNewSameProcessSuccessfulTypedEvent(){String e="mg_common_player_in {\"isIn\":true,\"retCode\":0}";assertTrue(VisibilityEvidence.event(line("101.1","11",e),new BigDecimal("101"),"11","mg_common_player_in","isIn",true));assertFalse(VisibilityEvidence.event(line("100.1","11",e),new BigDecimal("101"),"11","mg_common_player_in","isIn",true));assertFalse(VisibilityEvidence.event(line("101.1","12",e),new BigDecimal("101"),"11","mg_common_player_in","isIn",true));assertFalse(VisibilityEvidence.event(line("101.1","11",e.replace("true","\"true\"")),new BigDecimal("101"),"11","mg_common_player_in","isIn",true));assertFalse(VisibilityEvidence.event(line("101.1","11",e.replace(":0",":1")),new BigDecimal("101"),"11","mg_common_player_in","isIn",true));}
    @Test void loadingMarkerIsNotLoaded(){assertFalse(VisibilityEvidence.loaded(line("101.1","11","mg_common_game_load_percent {\"percent\":90,\"code\":0}"),new BigDecimal("101"),"11"));assertTrue(VisibilityEvidence.loaded(line("101.1","11","mg_common_game_load_percent {\"percent\":100,\"code\":0}"),new BigDecimal("101"),"11"));}
    @Test void extendedScopesLeaveLegacySnapshotsRestorable(){
        assertEquals(18,VisibilityEvidence.CASES.size());
        assertEquals(VisibilityEvidence.FIELDS,VisibilityEvidence.fieldsFor(List.of("join","ready")));
        var settlement=VisibilityEvidence.fieldsFor(List.of("settleClose"));
        assertTrue(settlement.containsAll(List.of("gameSettle","game_settle_close_btn")));
        assertFalse(settlement.contains("cancel_ready_btn"));
    }
    @Test void anotherPlayersEventCannotConfirmTheLocalClick(){String text=line("101.2","11","notifyAppChangePlayerStatus==== other-player mg_common_player_in {\"isIn\":true,\"retCode\":0}");assertFalse(VisibilityEvidence.event(text,new BigDecimal("101"),"11","mg_common_player_in","isIn",true,"local-player"));assertTrue(VisibilityEvidence.event(text.replace("other-player","local-player"),new BigDecimal("101"),"11","mg_common_player_in","isIn",true,"local-player"));}
    @Test void peerCaptainUsesCurrentEntryIdentityAndOnlyPostPushCaptainEvents() {
        var dev=org.mockito.Mockito.mock(VisibilityDevice.class,org.mockito.Mockito.CALLS_REAL_METHODS);
        org.springframework.test.util.ReflectionTestUtils.setField(dev,"entryStart",new BigDecimal("100"));
        String identity=line("101.1","11","mg_common_game_player_self_info {\"uid\":\"me\"}");
        String captain="peer mg_common_player_captain {\"isCaptain\":true,\"retCode\":0}";
        org.mockito.Mockito.doReturn(identity+line("103.1","11",captain)).when(dev).logs();
        assertDoesNotThrow(()->dev.requirePeerCaptain(new BigDecimal("102"),"11","peer"));
        org.mockito.Mockito.doReturn(identity+line("101.8","11",captain)).when(dev).logs();
        org.mockito.Mockito.doThrow(new IllegalStateException("still waiting")).when(dev).pause(400);
        assertEquals("still waiting",assertThrows(IllegalStateException.class,()->dev.requirePeerCaptain(new BigDecimal("102"),"11","peer")).getMessage());
    }
    @Test void localIdentityMustBelongToTheSameEntryAndProcess(){String text=line("100.5","11","mg_common_game_player_self_info {\"uid\":\"old-player\"}")+line("101.5","12","mg_common_game_player_self_info {\"uid\":\"other-process\"}")+line("101.5","11","mg_common_game_player_self_info {\"uid\":\"local-player\"}");assertEquals("local-player",VisibilityEvidence.selfId(text,new BigDecimal("101"),"11"));assertThrows(IllegalStateException.class,()->VisibilityEvidence.selfId(text,new BigDecimal("100"),"11"));}
}
