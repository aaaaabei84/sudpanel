package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import java.util.*;
import java.util.function.LongFunction;

/** 兼容 1.22.01/02 的无版本号指纹。只还原 JDK21 MapN 产生的自动追加顺序，再对整个原像验 SHA-256。 */
final class VisibilityLegacyDigest {
    private VisibilityLegacyDigest(){}
    private static final List<String> FIELDS=List.of("mg_id","app_id","room_id","machine_uid","human_count","ai_count","ai_level","game_seconds");
    private static final List<String> TAIL=List.of("mg_idd","app_idd","uid","peer_uid");
    private static final Set<String> COPIED=Set.of("runaway","leave","ready","cancelReady");

    private record Group(Set<String> keys,List<Suffix> suffixes) {
        void reorder(long salt,boolean forward){
            var direct=new ArrayList<>(mapOrder(FIELDS,salt,forward));
            direct.removeIf(k->!keys.contains(k));
            for(String k:TAIL)if(keys.contains(k))direct.add(k);
            var copied=mapOrder(direct,salt,forward);
            for(var suffix:suffixes)suffix.order(suffix.copied?copied:direct);
        }
    }
    private record Suffix(ArrayNode array,int start,Map<String,JsonNode> entries,boolean copied){
        void order(List<String> keys){
            int i=start;
            for(String key:keys){
                var item=entries.get(key);if(item!=null)array.set(i++,item);
            }
            if(i!=array.size())throw new IllegalStateException("不能完整复原历史环境变量顺序");
        }
    }

    static boolean matches(ObjectMapper json,Object plans,Object cases,String stored,LongFunction<Map<String,Integer>> prefixSizes) {
        if(stored==null||!stored.matches("[0-9a-f]{64}"))return false;
        var data=VisibilityResume.canonicalData(json,plans,cases);
        if(stored.equals(VisibilityResume.sha(json,data)))return true;
        var groups=new ArrayList<Group>();
        var capacities=new TreeSet<>(Set.of(2*FIELDS.size()));
        Map<Long,Map<String,Integer>> prefixes=new HashMap<>();
        for(var game:data.get(0)){
            var plan=game.path("plans");if(!plan.isObject())continue;
            JsonNode overrides=plan.path("scene").path("variables");
            var keys=new LinkedHashSet<String>();overrides.fieldNames().forEachRemaining(keys::add);
            if(keys.stream().anyMatch(k->!FIELDS.contains(k)&&!TAIL.contains(k)))return false;
            if(!keys.isEmpty())capacities.add(2*keys.size());
            List<Suffix> suffixes=new ArrayList<>();
            LongFunction<Map<String,Integer>> prefix=id->prefixes.computeIfAbsent(id,k->prefixSizes.apply(k));
            if(!collect(plan.path("scene"),overrides,false,prefix,suffixes))return false;
            var room=plan.path("room").fields();
            while(room.hasNext()){
                var field=room.next();
                if(!collect(field.getValue(),overrides,COPIED.contains(field.getKey()),prefix,suffixes))return false;
            }
            groups.add(new Group(keys,suffixes));
        }
        // 起始桶=floor(SALT32L * capacity / 2^32)。每个桶区间仅需尝试两个遍历方向。
        long full=1L<<32;
        var boundaries=new TreeSet<Long>();
        for(int cap:capacities)for(int i=0;i<cap;i++)boundaries.add((full*i+cap-1)/cap);
        for(long salt:boundaries)for(boolean forward:List.of(false,true)){
            for(var group:groups)group.reorder(salt,forward);
            if(stored.equals(VisibilityResume.sha(json,data)))return true;
        }
        return false;
    }

    private static boolean collect(JsonNode node,JsonNode overrides,boolean copied,LongFunction<Map<String,Integer>> prefix,List<Suffix> output){
        if(node.isContainerNode()&&node.has("spec")&&node.has("environment")){
            var env=node.get("environment");var sizes=prefix.apply(env.path("envId").asLong());
            for(String scope:List.of("base","header","body")){
                if(!(env.path("vars").path(scope) instanceof ArrayNode array))return false;
                int start=sizes.get(scope);if(start<0||start>array.size())return false;
                var expected=new HashSet<String>();overrides.fieldNames().forEachRemaining(expected::add);
                // 原环境前缀完整保留，包括同名项与原顺序；只允许重排 overrideBody 追加的唯一变量。
                for(int i=0;i<start;i++)expected.remove(array.get(i).path("name").asText().trim());
                Map<String,JsonNode> entries=new HashMap<>();
                for(int i=start;i<array.size();i++){
                    JsonNode v=array.get(i);String key=v.path("name").asText();
                    if(!expected.remove(key)||!v.path("value").equals(overrides.path(key))||!v.path("secret").isBoolean()||v.path("secret").asBoolean())return false;
                    entries.put(key,v);
                }
                if(!expected.isEmpty())return false;
                if(entries.size()>1)output.add(new Suffix(array,start,entries,copied));
            }
            return true;
        }
        for(var child:node)if(!collect(child,overrides,copied,prefix,output))return false;
        return true;
    }

    private static List<String> mapOrder(List<String> insertion,long salt,boolean forward){
        if(insertion.size()<2)return insertion;
        String[] table=new String[insertion.size()*2];
        for(String k:insertion){
            int at=Math.floorMod(k.hashCode(),table.length);
            while(table[at]!=null)at=(at+1)%table.length;
            table[at]=k;
        }
        int index=(int)((salt*table.length)>>>32);
        var keys=new ArrayList<String>(insertion.size());
        for(int i=0;i<table.length;i++){
            index=Math.floorMod(index+(forward?1:-1),table.length);
            if(table[index]!=null)keys.add(table[index]);
        }
        return keys;
    }
}
