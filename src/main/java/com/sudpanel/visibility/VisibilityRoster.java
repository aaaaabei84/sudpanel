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
    /** 保留接口原有字符串/数字类型；标签按游戏冻结，固定旧值也不能推给其它游戏或房间。 */
    static String pinTargets(String body,String mgid,String room,boolean requiresRoom) {
        try {
            var mapper=new ObjectMapper();
            var template=ApiJsonTemplate.protect(Objects.toString(body,""));
            if(!(mapper.readTree(template.json()) instanceof ObjectNode root)||!root.has("mg_id"))
                throw new IllegalArgumentException("显隐推送模板缺少 mg_id，不能确认目标游戏");
            if(mgid==null||!mgid.matches("[0-9]{1,32}"))throw new IllegalArgumentException("显隐推送缺少当前游戏 mgid");
            var mg=root.get("mg_id");
            if(mg.isIntegralNumber()||template.tokens().containsKey(mg.asText()))root.put("mg_id",new java.math.BigInteger(mgid));
            else if(mg.isTextual())root.put("mg_id",mgid);
            else throw new IllegalArgumentException("显隐接口模板 mg_id 须为字符串或整数");
            boolean pinned=false;
            if(root.has("room_id")){root.put("room_id",room);pinned=true;}
            if(root.get("data") instanceof ObjectNode data && data.has("room_id")){data.put("room_id",room);pinned=true;}
            if(requiresRoom&&!pinned)throw new IllegalArgumentException("显隐推送模板缺少当前房间 room_id");
            return template.restore(mapper.writeValueAsString(root));
        } catch(java.io.IOException invalid) { throw new IllegalArgumentException("显隐推送模板不是有效 JSON",invalid); }
    }

    static String unreadySelf(String body,String self) {
        try {
            var mapper=new ObjectMapper(); var template=ApiJsonTemplate.protect(body);
            var root=mapper.readTree(template.json());
            boolean found=false;
            for(var n:root.path("data").path("user_infos")) if(n instanceof ObjectNode player && self.equals(player.path("uid").asText())){
                player.put("is_ready",false);found=true;
            }
            if(!found)throw new IllegalArgumentException("本机UID不在推送名单中");
            return template.restore(mapper.writeValueAsString(root));
        } catch(java.io.IOException invalid) { throw new IllegalArgumentException("入座模板不是有效 JSON",invalid); }
    }
    static boolean supportsSeatTemplates(com.sudpanel.api.ApiSpec batch) {
        if(batch==null || !batch.enabled() || !"POST".equalsIgnoreCase(batch.method()) || batch.body()==null || batch.expectCodeIsBlank()) return false;
        String type=batch.options()==null?null:batch.options().bodyType();
        if(type!=null&&!type.isBlank()&&!"JSON".equalsIgnoreCase(type)&&!"RAW".equalsIgnoreCase(type))return false;
        try {
            var root=new ObjectMapper().readTree(ApiJsonTemplate.protect(batch.body()).json());
            return root!=null && "user_in_batch".equals(root.path("event").asText()) && root.path("data").path("user_infos").isArray();
        } catch(java.io.IOException | IllegalArgumentException invalid) { return false; }
    }

    static String newActionTemplate(String batchBody, VisibilityDevice.PlayerAction action) {
        try {
            var mapper=new ObjectMapper();
            var template=ApiJsonTemplate.protect(batchBody);
            ObjectNode root=(ObjectNode)mapper.readTree(template.json());
            // 不把批量加入的额外业务载荷复制到个人动作。
            root.retain("event","mg_id","app_id","timestamp");
            root.put("event",action.requestEvent);
            var data=root.putObject("data");
            data.put("uid","{{machine_uid}}");
            if(action==VisibilityDevice.PlayerAction.LEAVE) data.put("is_cancel_ready",true);
            else data.put("is_ready",action.expected);
            return template.restore(mapper.writeValueAsString(root));
        } catch(java.io.IOException invalid) { throw new IllegalArgumentException("批量加入模板无法生成玩家动作",invalid); }
    }

    static String actionBody(String body,String uid,VisibilityDevice.PlayerAction action) {
        try {
            var mapper=new ObjectMapper();
            var template=ApiJsonTemplate.protect(Objects.toString(body,""));
            var root=mapper.readTree(template.json());
            if(!(root instanceof ObjectNode object) || !action.requestEvent.equals(root.path("event").asText())
                    || !(root.path("data") instanceof ObjectNode data) || !data.has("uid"))
                throw new IllegalArgumentException(action.label+"模板需配置 "+action.requestEvent+" 与 data.uid");
            data.put("uid",uid);
            if(action==VisibilityDevice.PlayerAction.READY || action==VisibilityDevice.PlayerAction.CANCEL_READY)
                data.put("is_ready",action.expected);
            return template.restore(mapper.writeValueAsString(object));
        }catch(java.io.IOException invalid){throw new IllegalArgumentException(action.label+"模板不是有效 JSON",invalid);}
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
