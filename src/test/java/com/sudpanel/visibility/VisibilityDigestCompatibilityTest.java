package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sudpanel.api.*;
import com.sudpanel.perf.PerfGameParameters;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.TimeUnit;
import static org.junit.jupiter.api.Assertions.*;
import org.junit.jupiter.api.Test;

class VisibilityDigestCompatibilityTest {
    private static final ObjectMapper JSON=new ObjectMapper();
    private static final List<String> CASES=List.of("ready","kick");
    private static final Map<String,Integer> PREFIX=Map.of("base",2,"header",0,"body",1);

    private static List<Object> plans(boolean legacy){
        var input=new LinkedHashMap<String,Object>();
        for(String key:List.of("mgId","roomId","machineUid","aiCount","humanCount","aiLevel"))input.put(key,"fixture-"+key);
        Map<String,String> overrides;
        if(legacy){
            overrides=new LinkedHashMap<>();
            Map.of("mg_id","mgId","app_id","appId","room_id","roomId","machine_uid","machineUid",
                    "human_count","humanCount","ai_count","aiCount","ai_level","aiLevel","game_seconds","gameSeconds")
                    .forEach((name,key)->{if(input.containsKey(key))overrides.put(name,input.get(key).toString());});
            overrides.put("mg_idd",overrides.get("mg_id"));overrides.put("uid",overrides.get("machine_uid"));
        }else overrides=PerfGameParameters.values(input,null);
        overrides.put("peer_uid","fixture-peer");
        var vars=new ApiVariables.VarSet(List.of(new ApiVariables.Var("room_id","from environment"),new ApiVariables.Var("existing","unchanged")),
                List.of(),List.of(new ApiVariables.Var("machine_uid","original")));
        var env=new ApiRequestEngine.Environment(1,"fixture",UUID.randomUUID().toString(),vars,
                new ApiSigner.Config(false,"","","",""),false,"");
        var direct=Map.of("spec",Map.of("id",11),"environment",PerfGameParameters.apply(env,overrides,null));
        var copy=Map.of("spec",Map.of("id",12),"environment",PerfGameParameters.apply(env,legacy?Map.copyOf(overrides):overrides,null));
        return List.of(Map.of("plans",Map.of("scene",Map.of("variables",overrides,"prepare",List.of(direct),"cleanup",direct),
                "room",Map.of("seatJoin",direct,"leave",copy))));
    }

    public static void main(String[] args){
        String old=VisibilityResume.sha(JSON,VisibilityResume.canonicalData(JSON,plans(true),CASES));
        System.out.println(old+" "+VisibilityResume.fingerprint(JSON,plans(false),CASES));
    }

    @Test void freshJvmLegacySnapshotsMustMatchExactlyAndCurrentFingerprintIsStable() throws Exception{
        var plans=plans(false);
        String current=VisibilityResume.fingerprint(JSON,plans,CASES);
        for(int i=0;i<3;i++){
            var process=new ProcessBuilder(Path.of(System.getProperty("java.home"),"bin","java").toString(),
                    "-cp",System.getProperty("surefire.test.class.path",System.getProperty("java.class.path")),
                    getClass().getName()).start();
            try{
                assertTrue(process.waitFor(20,TimeUnit.SECONDS));assertEquals(0,process.exitValue());
                String[] values=new String(process.getInputStream().readAllBytes(),java.nio.charset.StandardCharsets.UTF_8).trim().split(" ");
                assertEquals(current,values[1]);String stored=values[0];
                assertTrue(VisibilityLegacyDigest.matches(JSON,plans,CASES,stored,id->PREFIX));
                var modified=VisibilityResume.canonicalData(JSON,plans,CASES).get(0);
                var body=(ObjectNode)modified.get(0).at("/plans/room/leave/spec");body.put("id",13);
                assertFalse(VisibilityLegacyDigest.matches(JSON,modified,CASES,stored,id->PREFIX));
                var reordered=VisibilityResume.canonicalData(JSON,plans,CASES).get(0);
                var prefix=(com.fasterxml.jackson.databind.node.ArrayNode)reordered.get(0).at("/plans/scene/prepare/0/environment/vars/base");
                var first=prefix.get(0);prefix.set(0,prefix.get(1));prefix.set(1,first);
                assertFalse(VisibilityLegacyDigest.matches(JSON,reordered,CASES,stored,id->PREFIX));
            }finally{if(process.isAlive())process.destroyForcibly();}
        }
    }
}
