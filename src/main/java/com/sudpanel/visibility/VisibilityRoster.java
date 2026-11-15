package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.*;
import com.sudpanel.api.ApiJsonTemplate;
import java.util.*;

/** 单独推送本机，确认队长后再补其他玩家；不改用例或环境原文。 */
final class VisibilityRoster {
    record Split(String selfBody,String othersBody,String selfUid,List<String> otherUids,String runawayUid){}
    static Split split(String body,String selfUid,String requestedRunaway,boolean needRunaway){
        if(selfUid==null||selfUid.isBlank())throw new IllegalArgumentException("请在游戏标签填写本机玩家UID");
        try{
            var json=new ObjectMapper();var template=ApiJsonTemplate.protect(body);
            var root=(ObjectNode)json.readTree(template.json());var infos=root.path("data").path("user_infos");
            if(!infos.isArray()||infos.isEmpty())throw new IllegalArgumentException("批量加入用例缺少data.user_infos名单");
            ObjectNode self=null;List<ObjectNode> others=new ArrayList<>();Set<String> ids=new HashSet<>();
            for(var n:infos){
                if(!n.isObject()||!n.path("uid").isTextual()||n.path("uid").asText().isBlank())throw new IllegalArgumentException("玩家名单UID须为明确字符串");
                String uid=n.path("uid").asText();if(!ids.add(uid))throw new IllegalArgumentException("玩家名单UID重复");
                ObjectNode row=(ObjectNode)n.deepCopy();
                if(uid.equals(selfUid)){if(row.path("is_ai").asInt(-1)!=0)throw new IllegalArgumentException("本机账号不能标记为AI");self=row;}
                else others.add(row);
            }
            if(self==null)throw new IllegalArgumentException("本机UID未出现在批量加入名单");
            String escape=null;
            if(needRunaway || requestedRunaway!=null&&!requestedRunaway.isBlank()&&others.stream().anyMatch(n->n.path("is_ai").asInt(-1)==1)){
                ObjectNode ai=others.stream().filter(n->n.path("is_ai").asInt(-1)==1).findFirst().orElseThrow(()->new IllegalArgumentException("逃跑场景至少需要一名AI"));
                String wanted=requestedRunaway==null||requestedRunaway.isBlank()?ai.path("uid").asText():requestedRunaway.trim();
                ObjectNode matching=others.stream().filter(n->wanted.equals(n.path("uid").asText())).findFirst().orElse(null);
                if(wanted.equals(selfUid)||matching!=null&&matching.path("is_ai").asInt(-1)!=1)throw new IllegalArgumentException("逃跑UID必须属于人机，不能使用本机或真人UID");
                if(matching!=null)ai=matching;
                ai.put("uid",wanted);escape=wanted;
            }
            ObjectNode selfRoot=root.deepCopy();((ObjectNode)selfRoot.path("data")).putArray("user_infos").add(self);
            String peers=null;
            if(!others.isEmpty()){ObjectNode peerRoot=root.deepCopy();ArrayNode list=((ObjectNode)peerRoot.path("data")).putArray("user_infos");others.forEach(list::add);peers=template.restore(json.writeValueAsString(peerRoot));}
            return new Split(template.restore(json.writeValueAsString(selfRoot)),peers,selfUid,
                    others.stream().map(n->n.path("uid").asText()).toList(),escape);
        }catch(java.io.IOException e){throw new IllegalArgumentException("玩家名单JSON无法解析",e);}
    }
    static String escapeBody(String body,String uid){
        try{
            var json=new ObjectMapper();var t=ApiJsonTemplate.protect(body);var root=json.readTree(t.json());
            if(!root.path("data").isObject()||!root.path("data").has("uid"))throw new IllegalArgumentException("逃跑用例必须有data.uid");
            ((ObjectNode)root.path("data")).put("uid",uid);
            return t.restore(json.writeValueAsString(root));
        }catch(java.io.IOException e){throw new IllegalArgumentException("逃跑用例JSON无法解析",e);}
    }
}
