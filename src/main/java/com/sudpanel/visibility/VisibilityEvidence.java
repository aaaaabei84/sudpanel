package com.sudpanel.visibility;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.*;
import java.math.BigDecimal;
import java.util.*;
import java.util.regex.*;

/** 配置日志只证明配置；截图的显隐结论留给人工。 */
public final class VisibilityEvidence {
    private VisibilityEvidence() {}
    public record Case(String id, String name, List<String> fields, String scene) {}
    public static final List<Case> CASES=List.of(
        new Case("join","加入游戏",List.of("join_btn"),"LOBBY"),
        new Case("ready","退出与准备",List.of("cancel_join_btn","ready_btn"),"JOINED"),
        new Case("start","开始游戏",List.of("start_btn"),"READY"),
        new Case("setting","大厅设置 / 音效",List.of("lobby_setting_btn"),"SETTINGS"),
        new Case("help","大厅帮助",List.of("lobby_help_btn"),"SETTINGS"),
        new Case("cancelReady","非房主取消准备",List.of("cancel_ready_btn"),"NON_HOST"),
        new Case("settlement","结算页面",List.of("gameSettle"),"SETTLED"),
        new Case("settleClose","结算关闭按钮",List.of("game_settle_close_btn"),"SETTLED"),
        new Case("settleAgain","再来一局按钮",List.of("game_settle_again_btn"),"SETTLED"),
        new Case("lobbyInfo","大厅版本号 / Ping / 游戏位",List.of("version","ping","lobby_players"),"LOBBY"),
        new Case("captain","大厅队长标识",List.of("lobby_player_captain_icon"),"CAPTAIN"),
        new Case("kick","大厅踢人按钮",List.of("lobby_player_kickout_icon"),"KICK"),
        new Case("lobbyRule","大厅玩法设置",List.of("lobby_game_setting"),"CAPTAIN"),
        new Case("gameSetting","对局内设置 / 音效",List.of("game_setting_btn"),"PLAYING_SETTINGS"),
        new Case("gameHelp","对局内帮助",List.of("game_help_btn"),"PLAYING_SETTINGS"),
        new Case("background","大厅背景图",List.of("game_bg"),"LOBBY"),
        new Case("logo","大厅Logo",List.of("logo"),"LOBBY"),
        new Case("runaway","对局内逃跑玩家标识",List.of("game_runway_image"),"RUNAWAY"));
    public static final List<String> FIELDS=List.of("join_btn","cancel_join_btn","ready_btn","start_btn","lobby_setting_btn","lobby_help_btn");
    private static final Pattern LINE=Pattern.compile("^\\s*(\\d+\\.\\d+)\\s+(\\d+)\\s+\\d+\\s+[VDIWEF]\\s+[^:]+:\\s?(.*)$");
    private static final ObjectMapper JSON=new ObjectMapper().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    public record LogLine(BigDecimal time,String pid,String message,String raw) {}
    public record Config(JsonNode value,String evidence,int copies,String pid) {}
    public static List<LogLine> lines(String text, BigDecimal start) {
        List<LogLine> result=new ArrayList<>();
        for(String line:text.split("\\R")) {
            Matcher m=LINE.matcher(line);
            if(m.matches()) { var time=new BigDecimal(m.group(1)); if(time.compareTo(start)>=0)result.add(new LogLine(time,m.group(2),m.group(3),line)); }
        }
        return result;
    }
    /** 同进程、同次进入且 marker 后 10 秒内的配置；重复一致保留，冲突或截断不采用。 */
    public static Config config(String text,BigDecimal start) {
        JsonNode value=null;String pid=null;int copies=0;StringBuilder evidence=new StringBuilder();
        Map<String,LogLine> markers=new HashMap<>();
        for(LogLine l:lines(text,start)) {
            boolean marker=l.message.contains("onGetGameCfg");
            if(marker)markers.put(l.pid,l);
            int at=marker?l.message.indexOf('{'):l.message.contains("getGameCfg success")?l.message.indexOf('{'):-1;
            if(at<0)continue;
            LogLine anchor=markers.get(l.pid);
            if(anchor==null||l.time.compareTo(anchor.time)<0||l.time.subtract(anchor.time).compareTo(BigDecimal.TEN)>0)continue;
            String raw=l.message.substring(at);
            if(raw.length()>262144)throw new IllegalStateException("配置 JSON 超限，未核验");
            JsonNode parsed;
            try { parsed=JSON.readTree(raw); } catch(Exception e){throw new IllegalStateException("本轮配置 JSON 不完整或格式错误，未核验");}
            if(!parsed.isObject()||!parsed.path("ui").isObject())throw new IllegalStateException("本轮返回空配置或没有 ui 对象，请使用配置生效的游戏入口");
            if(value!=null&&(!value.equals(parsed)||!Objects.equals(pid,l.pid)))throw new IllegalStateException("本轮出现冲突配置或多个进程，不能选择其中一条冒充通过");
            value=parsed;pid=l.pid;copies++;
            evidence.append(anchor.raw).append('\n');if(!anchor.raw.equals(l.raw))evidence.append(l.raw).append('\n');
        }
        return value==null?null:new Config(value,evidence.toString(),copies,pid);
    }
    public static Map<String,Boolean> targetValues(JsonNode config) {
        return targetValues(config,FIELDS);
    }
    static List<String> fieldsFor(Collection<String> selection){
        Set<String> fields=new LinkedHashSet<>(FIELDS);
        for(Case c:CASES)if(selection.contains(c.id())){
            fields.addAll(c.fields());if(c.scene().equals("SETTLED"))fields.add("gameSettle");
        }
        if(selection.contains("gameHelp"))fields.add("game_setting_btn");
        if(selection.contains("captain")||selection.contains("kick")){
            fields.add("lobby_players");fields.add("lobby_player_captain_icon");fields.add("lobby_player_kickout_icon");
        }
        return List.copyOf(fields);
    }
    static Map<String,Boolean> targetValues(JsonNode config,Collection<String> fields) {
        Map<String,Boolean> values=new LinkedHashMap<>();
        for(String field:fields){JsonNode value=config.path("ui").path(field).path("hide");if(!value.isBoolean())throw new IllegalStateException("配置缺少布尔字段 ui."+field+".hide");values.put(field,value.booleanValue());}
        return values;
    }
    public static List<String> compare(JsonNode actual,JsonNode original,Map<String,Boolean> expected) {
        JsonNode desired=original.deepCopy();
        for(var e:expected.entrySet()) ((com.fasterxml.jackson.databind.node.ObjectNode)desired.path("ui").path(e.getKey())).put("hide",e.getValue());
        List<String> errors=new ArrayList<>();
        for(var e:expected.entrySet()){JsonNode value=actual.path("ui").path(e.getKey()).path("hide");if(!value.isBoolean()||value.booleanValue()!=e.getValue())errors.add("ui."+e.getKey()+".hide：期望 "+e.getValue()+"，实际 "+value);}
        if(!desired.equals(actual)&&errors.isEmpty())errors.add("目标字段之外的配置发生变化，需核对完整 JSON");
        return errors;
    }
    public static boolean event(String text,BigDecimal start,String pid,String name,String field,boolean expected) {
        return event(text,start,pid,name,field,expected,null);
    }
    public static String selfId(String text,BigDecimal start,String pid){String id=null;for(LogLine l:lines(text,start))if(l.pid.equals(pid)&&l.message.contains("mg_common_game_player_self_info")){int at=l.message.indexOf('{');if(at<0)continue;try{JsonNode n=JSON.readTree(l.message.substring(at));if(n.path("uid").isTextual()&&!n.path("uid").asText().isBlank()){String next=n.path("uid").asText();if(id!=null&&!id.equals(next))throw new IllegalStateException("本轮玩家身份发生冲突");id=next;}}catch(java.io.IOException ignored){}}return id;}
    public static boolean event(String text,BigDecimal start,String pid,String name,String field,boolean expected,String selfId) {
        for(LogLine l:lines(text,start)) {
            if(!l.pid.equals(pid)||!l.message.contains(name))continue;
            if(selfId!=null&&!Pattern.compile("(?:^|\\s)"+Pattern.quote(selfId)+"\\s+"+Pattern.quote(name)+"\\s*\\{").matcher(l.message).find())continue;
            int at=l.message.indexOf('{');if(at<0)continue;
            try{JsonNode v=JSON.readTree(l.message.substring(at));if(v.path(field).isBoolean()&&v.path(field).booleanValue()==expected&&v.path("retCode").isIntegralNumber()&&v.path("retCode").bigIntegerValue().signum()==0)return true;}catch(Exception ignored){}
        }
        return false;
    }
    static boolean currentFlag(String text,BigDecimal start,String pid,String uid,String event,String field){
        return Boolean.TRUE.equals(currentValue(text,start,pid,uid,event,field));
    }
    static Boolean currentValue(String text,BigDecimal start,String pid,String uid,String event,String field){
        Boolean latest=null;
        var identity=Pattern.compile("(?:^|\\s)"+Pattern.quote(uid)+"\\s+"+Pattern.quote(event)+"\\s*\\{");
        for(LogLine l:lines(text,start)){
            if(!pid.equals(l.pid())||!identity.matcher(l.message()).find())continue;
            try{
                var n=JSON.readTree(l.message().substring(l.message().indexOf('{')));
                if(n.path(field).isBoolean()&&n.path("retCode").isIntegralNumber()&&n.path("retCode").bigIntegerValue().signum()==0)
                    latest=n.path(field).asBoolean();
            }catch(java.io.IOException ignored){}
        }
        return latest;
    }
    static String sceneEvidence(String text,BigDecimal start,String pid){
        var names=Set.of("mg_common_game_player_self_info","mg_common_game_state","mg_common_player_in",
                "mg_common_player_captain","mg_common_player_ready","mg_common_player_playing","mg_common_game_settle");
        return lines(text,start).stream().filter(l->pid.equals(l.pid())&&names.stream().anyMatch(n->l.message().contains(n)))
                .map(LogLine::raw).collect(java.util.stream.Collectors.joining("\n","", "\n"));
    }
    static boolean settled(String text,BigDecimal start,String pid){
        var event=Pattern.compile("(?:^|\\s)mg_common_game_settle\\s*(\\{.*)$");
        for(LogLine l:lines(text,start)){
            if(!pid.equals(l.pid()))continue;
            var m=event.matcher(l.message());if(!m.find())continue;
            try{
                var n=JSON.readTree(m.group(1));
                if(!n.isObject() || n.has("retCode") && (!n.path("retCode").isIntegralNumber() || n.path("retCode").bigIntegerValue().signum()!=0))continue;
                // 裸成功回执无法确认结算。只接受含实际结果的本进程结算事件。
                for(String key:List.of("results","players","rankList","resultList"))
                    if(n.path(key).isArray() && !n.path(key).isEmpty())return true;
            }catch(java.io.IOException ignored){}
        }
        return false;
    }
    public static boolean loaded(String text,BigDecimal start,String pid) {
        for(LogLine l:lines(text,start))if(l.pid.equals(pid)&&l.message.contains("mg_common_game_load_percent")) {
            int at=l.message.indexOf('{');if(at<0)continue;
            try{JsonNode n=JSON.readTree(l.message.substring(at));if(n.path("percent").isIntegralNumber()&&n.path("percent").bigIntegerValue().equals(java.math.BigInteger.valueOf(100))&&n.path("code").isIntegralNumber()&&n.path("code").bigIntegerValue().signum()==0)return true;}catch(Exception ignored){}
        }
        return false;
    }
}
