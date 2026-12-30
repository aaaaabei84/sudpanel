package com.sudpanel.visibility;

import com.sudpanel.api.*;
import com.sudpanel.perf.PerfRepository;
import com.sudpanel.perf.PerfGameParameters;
import com.sudpanel.perf.AiPlayers;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import java.util.*;
import java.util.function.Consumer;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/** 显隐只单独保存游戏 mgid；场景请求使用本轮明确选择的用例和冻结环境。 */
@Service
public class VisibilityScenes {
    public record Game(long id,String name,String shortName,String mgid,String roomId,String machineUid,
                       Integer humanCount,Integer aiCount,Integer aiLevel,String peerUid,String runawayUid) {
        public Game(long id,String name,String shortName,String mgid,String roomId,String machineUid,Integer humanCount,Integer aiCount,Integer aiLevel,String peerUid){
            this(id,name,shortName,mgid,roomId,machineUid,humanCount,aiCount,aiLevel,peerUid,null);
        }
    }
    public record Setup(Long envId,String roomId,String peerUid,List<Long> prepare,List<Long> settle,
                        Long cleanup,Long verifyCleanup,boolean confirmed,Request batchRequest,Request cleanupRequest){
        public Setup(Long envId,String roomId,String peerUid,List<Long> prepare,List<Long> settle,Long cleanup,Long verifyCleanup,boolean confirmed){
            this(envId,roomId,peerUid,prepare,settle,cleanup,verifyCleanup,confirmed,null,null);
        }
    }
    public record Request(String method,String url,String headers,String body,String expectCode){}
    record Bound(ApiSpec spec,ApiRequestEngine.Environment environment){}
    record Prepared(List<Bound> prepare,List<Bound> settle,Bound cleanup,Bound verifyCleanup,Map<String,String> variables,String peer,Long groupId){
        Prepared(List<Bound> prepare,List<Bound> settle,Bound cleanup,Bound verifyCleanup,Map<String,String> variables,String peer){
            this(prepare,settle,cleanup,verifyCleanup,variables,peer,null);
        }
    }
    private VisibilityApiCatalog catalog;
    @org.springframework.beans.factory.annotation.Autowired
    public VisibilityScenes(JdbcTemplate db,PerfRepository initialized,VisibilityApiCatalog catalog){
        this(db,initialized,catalog.runner(),catalog.repo());this.catalog=catalog;
    }
    private final JdbcTemplate db;
    private final ApiRunner runner;
    private final ApiRepository api;
    public VisibilityScenes(JdbcTemplate db,PerfRepository initialized,ApiRunner runner,ApiRepository api){
        this.db=db;this.runner=runner;this.api=api;
        db.execute("CREATE TABLE IF NOT EXISTS visibility_game_meta(game_id INTEGER PRIMARY KEY,mgid TEXT NOT NULL)");
        var columns=db.queryForList("PRAGMA table_info(visibility_game_meta)").stream().map(r->r.get("name").toString()).toList();
        for(var column:Map.of("room_id","TEXT","machine_uid","TEXT","human_count","INTEGER","ai_count","INTEGER","ai_level","INTEGER","peer_uid","TEXT","runaway_uid","TEXT","config_version","INTEGER NOT NULL DEFAULT 0").entrySet())
            if(!columns.contains(column.getKey()))db.execute("ALTER TABLE visibility_game_meta ADD COLUMN "+column.getKey()+" "+column.getValue());
        new TransactionTemplate(new DataSourceTransactionManager(db.getDataSource())).executeWithoutResult(status->{
            db.update("UPDATE visibility_game_meta SET room_id=(SELECT room_id FROM perf_game WHERE id=game_id),machine_uid=(SELECT machine_uid FROM perf_game WHERE id=game_id),human_count=(SELECT human_count FROM perf_game WHERE id=game_id),ai_count=(SELECT ai_count FROM perf_game WHERE id=game_id),ai_level=(SELECT ai_level FROM perf_game WHERE id=game_id),config_version=1 WHERE config_version=0");
        });
        db.update("INSERT OR IGNORE INTO visibility_game_meta(game_id,mgid,room_id,machine_uid,human_count,ai_count,ai_level,config_version) SELECT id,COALESCE(mg_id,''),room_id,machine_uid,human_count,ai_count,ai_level,1 FROM perf_game");
        db.execute("CREATE TRIGGER IF NOT EXISTS tr_visibility_game_delete AFTER DELETE ON perf_game BEGIN DELETE FROM visibility_game_meta WHERE game_id=OLD.id; END");
    }
    public List<Game> games(){
        return db.query("""
            SELECT g.id,g.name,g.short_name,COALESCE(v.mgid,g.mg_id,''),CASE WHEN v.game_id IS NULL THEN g.room_id ELSE v.room_id END,CASE WHEN v.game_id IS NULL THEN g.machine_uid ELSE v.machine_uid END,CASE WHEN v.game_id IS NULL THEN g.human_count ELSE v.human_count END,CASE WHEN v.game_id IS NULL THEN g.ai_count ELSE v.ai_count END,CASE WHEN v.game_id IS NULL THEN g.ai_level ELSE v.ai_level END,v.peer_uid,v.runaway_uid FROM perf_game g
            LEFT JOIN visibility_game_meta v ON v.game_id=g.id ORDER BY g.sort_order IS NULL,g.sort_order,g.id DESC
            """,(r,i)->new Game(r.getLong(1),r.getString(2),r.getString(3),r.getString(4),r.getString(5),r.getString(6),r.getObject(7)==null?null:r.getInt(7),r.getObject(8)==null?null:r.getInt(8),r.getObject(9)==null?null:r.getInt(9),r.getString(10),r.getString(11)));
    }
    Game game(long id){
        db.update("INSERT OR IGNORE INTO visibility_game_meta(game_id,mgid,room_id,machine_uid,human_count,ai_count,ai_level,config_version) SELECT id,COALESCE(mg_id,''),room_id,machine_uid,human_count,ai_count,ai_level,1 FROM perf_game WHERE id=?",id);
        return games().stream().filter(g->g.id()==id).findFirst().orElseThrow(()->new IllegalArgumentException("游戏已删除"));}
    void save(long id,String mgid){
        game(id);String value=Objects.toString(mgid,"").trim();
        if(!value.isEmpty()&&!value.matches("[0-9]{1,32}"))throw new IllegalArgumentException("mgid 请填1至32位数字");
        db.update("INSERT INTO visibility_game_meta(game_id,mgid) VALUES(?,?) ON CONFLICT(game_id) DO UPDATE SET mgid=excluded.mgid",id,value);
    }
    public void saveConfiguration(long id,Map<String,Object> input){
        Game previous=game(id);
        var json=new com.fasterxml.jackson.databind.ObjectMapper();
        var values=json.valueToTree(previous);
        for(var entry:input.entrySet()){
            if(!Set.of("mgid","roomId","machineUid","humanCount","aiCount","aiLevel","peerUid","runawayUid").contains(entry.getKey()))
                throw new IllegalArgumentException("不支持的游戏配置字段");
            ((com.fasterxml.jackson.databind.node.ObjectNode)values).set(entry.getKey(),json.valueToTree(entry.getValue()));
        }
        Game next=json.convertValue(values,Game.class);
        if(next.mgid()==null || !next.mgid().isBlank()&&!next.mgid().matches("[0-9]{1,32}"))throw new IllegalArgumentException("mgid需为数字");
        for(String value:Arrays.asList(next.roomId(),next.machineUid(),next.peerUid(),next.runawayUid()))
            if(value!=null&&value.length()>128)throw new IllegalArgumentException("房间或玩家标识过长");
        if(next.humanCount()!=null||next.aiCount()!=null)AiPlayers.requireValidCounts(next.humanCount()==null?1:next.humanCount(),next.aiCount()==null?0:next.aiCount());
        if(next.aiLevel()!=null&&(next.aiLevel()<0||next.aiLevel()>9999))throw new IllegalArgumentException("人机等级范围为0至9999");
        db.update("UPDATE visibility_game_meta SET mgid=?,room_id=?,machine_uid=?,human_count=?,ai_count=?,ai_level=?,peer_uid=?,runaway_uid=?,config_version=1 WHERE game_id=?",
            next.mgid().trim(),next.roomId(),next.machineUid(),next.humanCount(),next.aiCount(),next.aiLevel(),next.peerUid(),next.runawayUid(),id);
    }
    Map<String,Integer> environmentPrefixSizes(long id) {
        var vars=api.getVars(id);
        return Map.of("base",sourceSize(vars.base()),"header",sourceSize(vars.header()),"body",sourceSize(vars.body()));
    }
    private static int sourceSize(List<ApiVariables.Var> source) {
        return (int)source.stream().filter(v->v!=null&&v.name()!=null&&!v.name().isBlank()).count();
    }
    public List<Map<String,Object>> cases(){return api.listCases().stream().filter(ApiSpec::enabled).map(c->Map.<String,Object>of("id",c.id(),"name",c.displayName())).toList();}
    public List<Map<String,Object>> envs(){return api.listEnvs().stream().map(e->Map.<String,Object>of("id",e.id(),"name",e.name())).toList();}

    private Bound bind(long id,long env){
        var spec=api.getCase(id);
        if(spec==null||!spec.enabled())throw new IllegalArgumentException("场景用例已删除或停用");
        if(spec.timeoutOrDefault()>30_000)throw new IllegalArgumentException("显隐场景每步超时最多30秒，请调整用例后重试");
        String body=Objects.toString(spec.body(),"");
        if(!body.matches("(?s).*\\{\\{\\s*(?:mg_idd?|mgid)\\s*}}.*") || !body.matches("(?s).*\\{\\{\\s*room_id\\s*}}.*"))
            throw new IllegalArgumentException("场景用例正文须引用本轮游戏和房间变量："+spec.displayName());
        return new Bound(spec,runner.snapshotEnvironment(spec,env));
    }
    private List<Bound> bindAll(List<Long> ids,long env,int max){
        if(ids==null || ids.size()>max || ids.stream().anyMatch(Objects::isNull) || new HashSet<>(ids).size()!=ids.size())
            throw new IllegalArgumentException("请选择有效且不重复的场景用例");
        return ids.stream().map(id->bind(id,env)).toList();
    }
    Prepared prepare(Game game,Setup input,boolean needSettle,boolean needPeer){
        if(catalog!=null)return preparePrivate(game,input,needPeer,needSettle);
        if(game==null||!game.mgid().matches("[0-9]{1,32}")||input==null||!input.confirmed()||input.envId()==null
                || input.roomId()==null || !input.roomId().matches("[\\w.:-]{1,128}"))
            throw new IllegalArgumentException("接口场景需选游戏、mgid、专用测试房间、环境和收尾用例，并确认执行");
        String peer=Objects.toString(input.peerUid(),"").trim();
        if(needPeer && !peer.matches("[\\w.:-]{1,128}"))throw new IllegalArgumentException("请指定配合的真人队长 UID");
        var batch=input.batchRequest()!=null?bindRequest(input.batchRequest(),input.envId(),"批量加入玩家"):
                input.prepare()!=null && input.prepare().size()==1?bind(input.prepare().getFirst(),input.envId()):null;
        var cleanup=input.cleanupRequest()!=null?bindRequest(input.cleanupRequest(),input.envId(),"清理房间"):
                input.cleanup()!=null?bind(input.cleanup(),input.envId()):null;
        if(batch==null||cleanup==null)throw new IllegalArgumentException("请配置批量加入玩家和清理房间请求");
        var vars=Map.of("mg_id",game.mgid(),"mg_idd",game.mgid(),"mgid",game.mgid(),"room_id",input.roomId(),"peer_uid",peer);
        return new Prepared(List.of(batch),List.of(),cleanup,null,vars,peer);
    }
    private Prepared preparePrivate(Game game,Setup input,boolean needPeer,boolean needSettle){
        if(game==null||input==null||!input.confirmed())throw new IllegalArgumentException("请选择游戏并确认本轮配置");
        synchronized(catalog){
            catalog.validateSelection();
            var selected=catalog.selection();
            var values=new LinkedHashMap<String,Object>();
            values.put("mgId",game.mgid());values.put("roomId",game.roomId());values.put("machineUid",game.machineUid());
            values.put("humanCount",game.humanCount());values.put("aiCount",game.aiCount());values.put("aiLevel",game.aiLevel());
            var overrides=PerfGameParameters.values(values,null);
            if(game.peerUid()!=null&&!game.peerUid().isBlank())overrides.put("peer_uid",game.peerUid().trim());
            ApiSpec batch=api.getCase(selected.caseBatch()),clear=api.getCase(selected.caseClear());
            if(batch.expectCodeIsBlank()||clear.expectCodeIsBlank())throw new IllegalArgumentException("批量加入与清理房间需填写期望响应码");
            var environment=PerfGameParameters.apply(runner.snapshotEnvironment(batch,selected.envId()),overrides,null);
            var effective=new LinkedHashMap<String,String>();
            environment.vars().body().forEach(v->{if(v.name()!=null&&v.value()!=null)effective.put(v.name().trim(),v.value());});
            String room=effective.get("room_id"),mg=effective.get("mg_id"),peer=effective.getOrDefault("peer_uid","");
            if(room==null||room.isBlank()||room.length()>128||mg==null||!mg.matches("[0-9]{1,32}"))
                throw new IllegalArgumentException("请在游戏标签或所选环境填写有效mg_id和room_id");
            if(needPeer&&peer.isBlank())throw new IllegalArgumentException("取消准备需填写配合真人队长UID");
            overrides.put("mg_id",mg);overrides.put("room_id",room);
            String body=batch.body();
            if(game.humanCount()!=null||game.aiCount()!=null||game.machineUid()!=null&&!game.machineUid().isBlank()){
                int humans=game.humanCount()==null?1:game.humanCount();
                int ais=game.aiCount()==null?Math.max(0,AiPlayers.playerCountOf(body)-humans):game.aiCount();
                var roster=AiPlayers.withRoster(body,new AiPlayers.RosterSpec(humans,ais,game.aiLevel(),game.machineUid()));
                if(!roster.applied())throw new IllegalArgumentException("批量加入玩家名单无法生成："+roster.detail().replace("，按原文推送",""));
                body=roster.body();
            }
            if(needPeer){
                if(game.machineUid()==null||game.machineUid().isBlank()||peer.equals(game.machineUid().trim()))
                    throw new IllegalArgumentException("非房主场景需填写不同的本机UID和真人队长UID");
                try{
                    var mapper=new com.fasterxml.jackson.databind.ObjectMapper();
                    var template=ApiJsonTemplate.protect(body);
                    var root=mapper.readTree(template.json());
                    var humans=new ArrayList<com.fasterxml.jackson.databind.node.ObjectNode>();
                    for(var row:root.path("data").path("user_infos"))if(row.isObject()&&row.path("is_ai").asInt(-1)==0)humans.add((com.fasterxml.jackson.databind.node.ObjectNode)row);
                    if(humans.size()<2)throw new IllegalArgumentException("非房主场景需至少两名真人，请在游戏标签设置");
                    humans.get(0).put("uid",peer);humans.get(1).put("uid",game.machineUid().trim());
                    body=template.restore(mapper.writeValueAsString(root));
                }catch(java.io.IOException invalid){throw new IllegalArgumentException("批量加入玩家JSON不可读",invalid);}
            }
            AiPlayers.requireValidBodyCount(body);
            var frozenBatch=copyRequest(batch,VisibilityRoster.pinTargets(body,mg,room,true),batch.asserts());
            var frozenClear=copyRequest(clear,VisibilityRoster.pinTargets(clear.body(),mg,room,true),null);
            var clearEnvironment=PerfGameParameters.apply(runner.snapshotEnvironment(clear,selected.envId()),overrides,null);
            var startRequests=new ArrayList<Bound>();
            if(needSettle){
                var start=selected.caseStart()==null?null:api.getCase(selected.caseStart());
                if(start==null||start.expectCodeIsBlank())throw new IllegalArgumentException("请配置开始游戏请求和期望响应码");
                startRequests.add(new Bound(copyRequest(start,VisibilityRoster.pinTargets(start.body(),mg,room,true),start.asserts()),
                        PerfGameParameters.apply(runner.snapshotEnvironment(start,selected.envId()),overrides,null)));
            }
            return new Prepared(List.of(new Bound(frozenBatch,environment)),List.copyOf(startRequests),new Bound(frozenClear,clearEnvironment),null,
                    Collections.unmodifiableMap(new LinkedHashMap<>(overrides)),peer,selected.groupId());
        }
    }
    <T> T freezeTogether(java.util.function.Supplier<T> snapshot) {
        synchronized(catalog==null ? this : catalog){return snapshot.get();}
    }

    record Plans(Prepared scene,RoomPlan room){}
    Plans prepareAll(Game game,Setup setup,boolean needStart,boolean needPeer,boolean expanded,boolean needRunaway){
        return prepareAll(game,setup,needStart,needPeer,expanded,needRunaway,false,false);
    }
    Plans prepareAll(Game game,Setup setup,boolean needStart,boolean needPeer,boolean expanded,boolean needRunaway,
                     boolean needLeave,boolean needReady) {
        if(catalog==null){
            if(needLeave||needReady||expanded)throw new IllegalArgumentException("玩家接口动作需使用显隐专属用例组和环境");
            return new Plans(prepare(game,setup,needStart,needPeer),null);
        }
        synchronized(catalog){
            var plan=prepare(game,setup,needStart,needPeer);
            return new Plans(plan,expanded?prepareRoom(plan,game,needRunaway,needLeave,needReady):null);
        }
    }
    record RoomPlan(Bound selfJoin,Bound others,Bound runaway,String selfUid,List<String> otherUids,String runawayUid,
                    Bound leave,Bound ready,Bound cancelReady,Bound seatJoin,Bound nonHostJoin){}
    private Bound freezeAction(Long id,Prepared plan,String self, VisibilityDevice.PlayerAction action) {
        ApiSpec spec=id==null?null:api.getCase(id);
        if(spec==null||!spec.enabled()||!Objects.equals(spec.groupId(),plan.groupId())||spec.expectCodeIsBlank())
            throw new IllegalArgumentException("请在显隐接口管理中为当前分组绑定"+action.label+"用例和期望响应码");
        String type=spec.options()==null?null:spec.options().bodyType();
        if(!"POST".equalsIgnoreCase(spec.method()) || type!=null && !type.isBlank() && !Set.of("JSON","RAW").contains(type.toUpperCase(Locale.ROOT)))
            throw new IllegalArgumentException(action.label+"需使用 JSON 请求正文的 POST 模板");
        String body=VisibilityRoster.pinTargets(spec.body(),plan.variables().get("mg_id"),plan.variables().get("room_id"),false);
        body=VisibilityRoster.actionBody(body,self,action);
        var env=runner.snapshotEnvironment(spec,plan.cleanup().environment().envId());
        return new Bound(copyRequest(spec,body,spec.asserts()),PerfGameParameters.apply(env,plan.variables(),null));
    }
    private RoomPlan prepareRoom(Prepared plan,Game game,boolean needRunaway,boolean needLeave,boolean needReady){
        var batch=plan.prepare().getFirst();
        var split=VisibilityRoster.split(batch.spec().body(),game.machineUid(),game.runawayUid(),needRunaway);
        Bound escape=null;
        if(needRunaway){
            synchronized(catalog){
                Long id=catalog.selection().caseRunaway();
                ApiSpec spec=id==null?null:api.getCase(id);
                if(spec==null||!spec.enabled()||!Objects.equals(spec.groupId(),plan.groupId())||spec.expectCodeIsBlank())
                    throw new IllegalArgumentException("请在显隐接口管理中为当前分组绑定逃跑用例和期望响应码");
                String scoped=VisibilityRoster.pinTargets(spec.body(),plan.variables().get("mg_id"),plan.variables().get("room_id"),true);
                String body=VisibilityRoster.escapeBody(scoped,split.runawayUid());
                escape=new Bound(copyRequest(spec,body,spec.asserts()),PerfGameParameters.apply(runner.snapshotEnvironment(spec,plan.cleanup().environment().envId()),
                        plan.variables(),null));
            }
        }
        var roles=catalog.selection();
        return new RoomPlan(new Bound(copyRequest(batch.spec(),split.selfBody(),batch.spec().asserts()),batch.environment()),
                split.othersBody()==null?null:new Bound(copyRequest(batch.spec(),split.othersBody(),batch.spec().asserts()),batch.environment()),
                escape,split.selfUid(),split.otherUids(),split.runawayUid(),
                needLeave?freezeAction(roles.caseLeave(),plan,split.selfUid(),VisibilityDevice.PlayerAction.LEAVE):null,
                needReady?freezeAction(roles.caseReady(),plan,split.selfUid(),VisibilityDevice.PlayerAction.READY):null,
                needReady?freezeAction(roles.caseCancelReady(),plan,split.selfUid(),VisibilityDevice.PlayerAction.CANCEL_READY):null,
                needLeave?new Bound(copyRequest(batch.spec(),VisibilityRoster.unreadySelf(split.selfBody(),split.selfUid()),batch.spec().asserts()),batch.environment()):null,
                needReady?new Bound(copyRequest(batch.spec(),VisibilityRoster.unreadySelf(batch.spec().body(),split.selfUid()),batch.spec().asserts()),batch.environment()):null);
    }
    private static ApiSpec copyRequest(ApiSpec spec,String body,String asserts){
        return new ApiSpec(spec.id(),spec.name(),spec.method(),spec.url(),spec.headers(),body,spec.note(),
                spec.expectStatus(),spec.expectCode(),Math.min(spec.timeoutOrDefault(),30000),spec.insecure(),spec.enabled(),spec.groupId(),asserts,spec.options());
    }

    private Bound bindRequest(Request input,long env,String name){
        if(input.url()==null||input.url().isBlank()||input.expectCode()==null||input.expectCode().isBlank())
            throw new IllegalArgumentException(name+"需填写请求地址和期望响应码");
        var spec=new ApiSpec(null,name,Objects.toString(input.method(),"POST"),input.url(),input.headers(),input.body(),
                "", "200",input.expectCode(),30000,false,true,null,null);
        return new Bound(spec,runner.snapshotEnvironment(spec,env));
    }
    record Step(Long caseId,String name,Integer httpStatus,String code,String verdict,Long elapsedMs,int timeoutMs,String reason,String error,int attempt,boolean retryPlanned){}
    static boolean retryableBeforePublication(ApiExec result){
        if(!ApiExec.ERROR.equals(result.verdict())||result.httpStatus()!=null||result.metadata()==null)return false;
        try{
            var meta=new com.fasterxml.jackson.databind.ObjectMapper().readTree(result.metadata());
            return meta!=null&&(meta.path("retryableTlsHandshake").booleanValue() || meta.path("retryableConnectFailure").booleanValue());
        }
        catch(java.io.IOException invalid){return false;}
    }
    void send(List<Bound> chain,Prepared plan,Runnable check,Consumer<String> progress){
        send(chain,plan,check,progress,step->{});
    }
    void send(List<Bound> chain,Prepared plan,Runnable check,Consumer<String> progress,Consumer<Step> receipt){
        int n=0;
        for(var bound:chain){
          ++n;
          for(int attempt=1;attempt<=2;attempt++){
            check.run();progress.accept("执行场景用例："+bound.spec().displayName());
            var result=runner.executeSceneWithEnvironment(bound.spec(),bound.environment(),plan.variables(),null,0,n);
            boolean retry=attempt==1&&retryableBeforePublication(result);
            receipt.accept(new Step(bound.spec().id(),bound.spec().displayName(),result.httpStatus(),result.respCode(),result.verdict(),
                    result.elapsedMs(),bound.spec().timeoutOrDefault(),result.reason(),result.error(),attempt,retry));
            if(retry){
                progress.accept("连接建立失败，业务请求正文尚未发布，重新连接一次："+bound.spec().displayName());check.run();
                try{Thread.sleep(350);}catch(InterruptedException interrupted){Thread.currentThread().interrupt();throw new IllegalStateException("操作已中断",interrupted);}
                continue;
            }
            if(!"PASS".equals(result.verdict()) || result.httpStatus()==null || result.httpStatus()/100!=2
                   )
                throw new IllegalStateException(bound.spec().displayName()+"未完成："+Objects.toString(result.reason(),Objects.toString(result.error(),result.verdict()))
                        +"（耗时"+Objects.toString(result.elapsedMs(),"未记录")+"ms，超时"+bound.spec().timeoutOrDefault()+"ms）");
            break;
          }
        }
    }
}
