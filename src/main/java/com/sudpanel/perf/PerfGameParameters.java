package com.sudpanel.perf;

import com.sudpanel.api.ApiRequestEngine;
import com.sudpanel.api.ApiSigner;
import com.sudpanel.api.ApiVariables;
import java.util.*;

/** 每游戏只覆盖本次请求的环境副本；环境原配置保存在目录中。 */
public final class PerfGameParameters {
    static final String POLICY = "interface.gameOverrides";
    static final String VERSION = "ALL_SCOPES_V1";
    private PerfGameParameters() {}

    public static Map<String,String> values(Map<String,Object> game,PerfExecutionPlan plan) {
        Map<String,String> out=new LinkedHashMap<>();
        Map<String,String> fields=Map.of("mg_id","mgId","app_id","appId","room_id","roomId",
                "machine_uid","machineUid","human_count","humanCount","ai_count","aiCount",
                "ai_level","aiLevel","game_seconds","gameSeconds");
        // 已有环境变量顺序由 overlay 保留；新补入的标签变量按固定名称顺序追加。
        fields.keySet().stream().sorted().forEach(name->{
            Object value=game.get(fields.get(name));
            if(value!=null&&!value.toString().isBlank())out.put(name,value.toString().trim());
        });
        if(plan!=null&&!VERSION.equals(plan.settings().get(POLICY)))out.keySet().retainAll(Set.of("mg_id","app_id","room_id"));
        if(out.containsKey("mg_id"))out.put("mg_idd",out.get("mg_id"));
        if(out.containsKey("app_id"))out.put("app_idd",out.get("app_id"));
        if(out.containsKey("machine_uid"))out.put("uid",out.get("machine_uid"));
        return out;
    }

    public static ApiRequestEngine.Environment apply(ApiRequestEngine.Environment base,Map<String,String> values,PerfExecutionPlan plan) {
        if(plan!=null&&!VERSION.equals(plan.settings().get(POLICY)))return base;
        var vars=base.vars();var sign=base.sign();
        var combined=new ApiVariables.VarSet(overlay(vars.base(),values),overlay(vars.header(),values),overlay(vars.body(),values));
        var effectiveSign=new ApiSigner.Config(sign.enabled(),values.getOrDefault("app_id",sign.appId()),
                sign.appSecret(),sign.nonce(),values.getOrDefault("mg_id",sign.mgId()));
        return new ApiRequestEngine.Environment(base.envId(),base.envName(),base.capturedAt(),combined,effectiveSign,
                base.strictVariables(),base.inheritedProxy(),base.cookieScope());
    }

    private static List<ApiVariables.Var> overlay(List<ApiVariables.Var> source,Map<String,String> values) {
        // 使用现有变量覆盖规则，保留保密标记和原有变量顺序。
        return ApiVariables.overrideBody(new ApiVariables.VarSet(List.of(),List.of(),source),values).body();
    }
}
