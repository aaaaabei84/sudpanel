package com.sudpanel.api;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

/** 让结构编辑支持未加引号的变量；变量仍在真正发送时解析和签名。 */
public record ApiJsonTemplate(String json, Map<String,String> tokens) {
    public static ApiJsonTemplate protect(String body) {
        StringBuilder json=new StringBuilder();
        Map<String,String> tokens=new LinkedHashMap<>();
        String prefix="__sud_json_"+UUID.randomUUID().toString().replace("-","")+"_";
        boolean quoted=false;
        for(int i=0;i<body.length();i++){
            char ch=body.charAt(i);
            if(quoted && ch=='\\' && i+1<body.length()){
                json.append(ch).append(body.charAt(++i));continue;
            }
            if(ch=='"'){quoted=!quoted;json.append(ch);continue;}
            if(!quoted && body.startsWith("{{",i)){
                int end=body.indexOf("}}",i+2);
                if(end>=0){
                    String token=prefix+tokens.size();
                    tokens.put(token,body.substring(i,end+2));
                    json.append('"').append(token).append('"');
                    i=end+1;continue;
                }
            }
            json.append(ch);
        }
        return new ApiJsonTemplate(json.toString(),Map.copyOf(tokens));
    }
    public String restore(String edited){
        for(var entry:tokens.entrySet())edited=edited.replace("\""+entry.getKey()+"\"",entry.getValue());
        return edited;
    }
}
