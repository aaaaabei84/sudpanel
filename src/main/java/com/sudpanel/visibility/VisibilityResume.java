package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.*;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.*;
import java.security.*;
import java.util.*;
import java.util.function.Function;

/** 续跑只复用完成收尾并有对应磁盘证据的变体。冻结配置以规范 JSON 的摘要比较。 */
final class VisibilityResume {
    private VisibilityResume(){}
    static String fingerprint(ObjectMapper json,Object plans,Object cases) {
        return "v2:"+sha(json,canonicalData(json,plans,cases));
    }
    static JsonNode canonicalData(ObjectMapper json,Object plans,Object cases) {
        ArrayNode data=json.createArrayNode();
        data.add((JsonNode)json.valueToTree(plans));data.add((JsonNode)json.valueToTree(cases));
        return canonical(json,data);
    }
    static String sha(ObjectMapper json, JsonNode data){
        try{return hex(digest().digest(json.writeValueAsBytes(data)));}
        catch(IOException e){throw new IllegalStateException("无法冻结本次游戏和接口参数",e);}
    }
    private static JsonNode canonical(ObjectMapper json,JsonNode node){
        if(node.isArray()){
            ArrayNode out=json.createArrayNode();node.forEach(v->out.add(canonical(json,v)));return out;
        }
        if(!node.isObject())return node;
        ObjectNode out=json.createObjectNode();
        var keys=new TreeSet<String>();node.fieldNames().forEachRemaining(keys::add);
        // Environment.capturedAt 是读取环境快照的墙钟；不属于业务参数。
        if(node.has("envId")&&node.has("vars")&&node.has("strictVariables"))keys.remove("capturedAt");
        for(String k:keys)out.set(k,canonical(json,node.get(k)));return out;
    }
    private static MessageDigest digest(){try{return MessageDigest.getInstance("SHA-256");}catch(NoSuchAlgorithmException e){throw new IllegalStateException(e);}}
    private static String hex(byte[] bytes){return HexFormat.of().formatHex(bytes);}
    static ObjectNode seal(ObjectMapper json,Function<String,Path> file,String row,String variant,ObjectNode e){
        String base=e.path("screenshot").asText("").replaceFirst("\\.png$","");
        if(!base.matches("(?:a[1-9][0-9]*-)?"+java.util.regex.Pattern.quote(row+"-"+variant)))throw new IllegalStateException("证据与游戏轮次不匹配");
        List<String> names=new ArrayList<>(List.of(base+".png",base+".json",base+".log"));
        if(!names.get(0).equals(e.path("screenshot").asText())||!names.get(1).equals(e.path("configFile").asText())||!names.get(2).equals(e.path("logFile").asText()))
            throw new IllegalStateException("本轮缺少截图或配置日志");
        if(e.has("sceneLogFile")){
            if(!(base+"-scene.log").equals(e.path("sceneLogFile").asText()))throw new IllegalStateException("场景日志轮次不一致");
            names.add(base+"-scene.log");
        }
        for(JsonNode extra:e.path("extraScreenshots")){
            String name=extra.asText();if(!Set.of(base+"-game.png",base+"-lobby.png").contains(name))throw new IllegalStateException("补充截图轮次不一致");
            names.add(name);
        }
        var hashes=json.createObjectNode();
        for(String name:names){
            Path p=file.apply(name);
            try(InputStream in=Files.newInputStream(p,LinkOption.NOFOLLOW_LINKS)){
                if(Files.size(p)==0)throw new IOException("empty");
                var hash=digest();byte[] buffer=new byte[32768];int count;
                while((count=in.read(buffer))!=-1)hash.update(buffer,0,count);
                hashes.put(name,hex(hash.digest()));
            }catch(IOException ex){throw new IllegalStateException("无法核对本轮证据文件："+name,ex);}
        }
        return hashes;
    }
}
