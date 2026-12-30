package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.config.AppProperties;
import jakarta.annotation.PreDestroy;
import java.math.BigDecimal;
import java.nio.file.*;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/** 显式启动的一次性设备任务；证据与恢复意图逐步原子落盘，重启不自动操作手机。 */
@Service
public class VisibilityService {
    public record Start(String deviceSerial,List<String> caseIds,Long gameId,VisibilityScenes.Setup setup,
                        Instant stopAt,List<Long> gameIds) {
        public Start(String serial,List<String> cases,Long game,VisibilityScenes.Setup setup,Instant stopAt) {
            this(serial,cases,game,setup,stopAt,null);
        }
        public Start(String serial,List<String> cases){this(serial,cases,null,null,null);}
        public Start(String serial,List<String> cases,Long game,VisibilityScenes.Setup setup){this(serial,cases,game,setup,null);}
    }
    @org.springframework.beans.factory.annotation.Autowired
    private VisibilityScenes scenes;
    @org.springframework.beans.factory.annotation.Autowired
    private VisibilityCalibration calibration;
    private void calibrationIdle(){idle();if(records.values().stream().anyMatch(n->Set.of("PENDING","FAILED").contains(n.path("restoration").asText())||Set.of("PENDING","FAILED").contains(n.path("sceneCleanup").asText())))throw new IllegalStateException("请先完成上一轮配置恢复和房间收尾");}
    public synchronized VisibilityCalibration.View calibration(long game){return calibration.view(game);}
    public synchronized VisibilityCalibration.Capture captureCalibration(VisibilityCalibration.CaptureInput input){calibrationIdle();calibrating=true;try{return calibration.capture(input);}finally{calibrating=false;}}
    public synchronized Map<String,Boolean> tryCalibration(VisibilityCalibration.PointInput input){calibrationIdle();calibrating=true;try{return calibration.tryPoint(input);}finally{calibrating=false;}}
    public synchronized VisibilityCalibration.View saveCalibration(VisibilityCalibration.PointInput input){calibrationIdle();calibrating=true;try{return calibration.save(input);}finally{calibrating=false;}}


    public synchronized void saveGame(long game,String mgid){idle();scenes.save(game,mgid);}
    public synchronized void saveGameConfiguration(long game,Map<String,Object> input){idle();scenes.saveConfiguration(game,input);}
    public synchronized JsonNode acknowledgeRoom(String id,long revision){
        idle();var current=record(id);
        if(revision!=current.path("revision").asLong() || !Set.of("PENDING","FAILED").contains(current.path("sceneCleanup").asText()))
            throw new IllegalStateException("操作状态已变化，请刷新");
        update(id,n->n.put("sceneCleanup","MANUALLY_VERIFIED"));return get(id);
    }
    private static boolean expansionCase(VisibilityEvidence.Case c){return Set.of("CAPTAIN","KICK","PLAYING","PLAYING_SETTINGS","RUNAWAY").contains(c.scene());}
    private static boolean sceneCase(VisibilityEvidence.Case c){return Set.of("JOINED","READY","NON_HOST","SETTLED").contains(c.scene())||expansionCase(c);}
    private static boolean playingCase(VisibilityEvidence.Case c){return Set.of("PLAYING","PLAYING_SETTINGS","RUNAWAY").contains(c.scene());}
    private record GamePlan(VisibilityScenes.Game game, VisibilityDevice.Profile profile, VisibilityScenes.Plans plans) {
        Long gameId(){return game==null?null:game.id();}
        String prefix(boolean multi){return multi?"g"+gameId()+"-":"";}
    }

    private List<GamePlan> gamePlans(Start input, List<VisibilityEvidence.Case> cases) {
        List<Long> ids=input.gameIds();
        if(ids==null) ids=Collections.singletonList(input.gameId()); // 单游戏旧客户端可沿用基础标定
        else if(ids.isEmpty()||ids.stream().anyMatch(id->id==null||id<=0)||new HashSet<>(ids).size()!=ids.size()
                ||input.gameId()!=null && !ids.equals(List.of(input.gameId()))) {
            throw new IllegalArgumentException("请选择至少一款不重复的游戏");
        }
        var base=profile();
        boolean external=cases.stream().anyMatch(VisibilityService::sceneCase);
        boolean peer=input.caseIds().contains("cancelReady");
        boolean ready=peer||input.caseIds().contains("start");
        boolean leave=ready||input.caseIds().contains("ready");
        boolean split=leave||cases.stream().anyMatch(VisibilityService::expansionCase);
        boolean start=cases.stream().anyMatch(c->c.scene().equals("SETTLED")||playingCase(c));
        var list=new ArrayList<GamePlan>();
        for(Long id:ids){
            var game=id==null?null:scenes.game(id);
            try {
                var p=game==null?base:VisibilityCalibration.profileForRun(json,profileFile,base,id,game.name());
                validate(p);
                if(!p.deviceSerial().equals(input.deviceSerial())||!p.packageName().equals(base.packageName())
                        ||p.width()!=base.width()||p.height()!=base.height())throw new IllegalArgumentException("设备、宿主或屏幕尺寸与本机标定不一致");
                if(cases.stream().anyMatch(c->c.scene().equals("SETTINGS"))&&!p.points().containsKey("settings"))throw new IllegalArgumentException("请先在游戏标签标定大厅设置入口");
                if(cases.stream().anyMatch(c->c.scene().equals("PLAYING_SETTINGS"))&&!p.points().containsKey("gameSettings"))throw new IllegalArgumentException("请先在游戏标签标定对局内设置入口");
                if(external&&(game==null||scenes==null))throw new IllegalArgumentException("请选择用于接口场景的游戏标签");
                if(external&&ids.size()>1&&(game.mgid()==null||game.mgid().isBlank()||game.roomId()==null||
                        game.roomId().isBlank()||game.machineUid()==null||game.machineUid().isBlank()))
                    throw new IllegalArgumentException("多游戏接口场景须在各游戏标签明确填写 mgid、房间 ID 和本机 UID");
                var plans=external?scenes.prepareAll(game,input.setup(),start,peer,split,input.caseIds().contains("runaway"),leave,ready):null;
                if(input.caseIds().contains("kick")&&plans.room().others()==null)throw new IllegalArgumentException("踢人标识需至少一名其它玩家，请在标签配置人机数量");
                list.add(new GamePlan(game,p,plans));
            } catch(IllegalArgumentException|IllegalStateException failure) {
                throw new IllegalArgumentException((game==null?"":game.name()+"：")+safe(failure),failure);
            }
        }
        return List.copyOf(list);
    }

    public record Review(String caseId,String verdict,String note,long expectedRevision) {}
    private final AdbClient adb;private final ObjectMapper json;private final Path root,profileFile;
    private final ObjectProvider<MaintenanceActivity> activity;private final JdbcTemplate jdbc;
    private final AtomicBoolean cancelled=new AtomicBoolean();private volatile Thread worker;private volatile String activeId;private volatile boolean calibrating;
    private final Map<String,ObjectNode> records=new LinkedHashMap<>();private volatile boolean closing;
    public VisibilityService(AdbClient adb,ObjectMapper json,AppProperties props,ObjectProvider<MaintenanceActivity> activity,JdbcTemplate jdbc) {
        this.adb=adb;this.json=json;this.activity=activity;this.jdbc=jdbc;
        root=Path.of(props.dbPath()).toAbsolutePath().getParent().resolve("screenshots/ui-visibility");
        profileFile=Path.of(props.resourceIdFile()).toAbsolutePath().getParent().resolve("ui-visibility.json");
        try {
            Files.createDirectories(root);
            try(var dirs=Files.list(root)){for(Path dir:dirs.filter(d->Files.isDirectory(d,LinkOption.NOFOLLOW_LINKS)).toList()) {
                Path file=dir.resolve("run.json");if(!Files.isRegularFile(file,LinkOption.NOFOLLOW_LINKS)||!dir.getFileName().toString().matches("[a-f0-9-]{36}"))continue;
                var n=(ObjectNode)json.readTree(Files.readString(file));String id=n.path("id").asText();if(!id.equals(dir.getFileName().toString()))continue;
                records.put(id,n);
                if(Set.of("RUNNING","STOPPING").contains(n.path("status").asText())){n.put("status","INTERRUPTED");n.put("stage","平台重启，未自动续跑");n.put("notice","原配置待恢复，恢复后可开始新任务");persist(n);}
            }}
        }catch(Exception e){throw new IllegalStateException("UI 显隐记录不可读，未覆盖已有证据",e);}
    }
    private VisibilityDevice.Profile profile(){try {var p=json.readValue(Files.readString(profileFile),VisibilityDevice.Profile.class);validate(p);return p;}catch(Exception e){throw new IllegalArgumentException("尚未完成本机游戏布局标定，不能开始自动点击",e);}}
    private static void validate(VisibilityDevice.Profile p){if(p==null||p.gameName()==null||p.entryText()==null||p.deviceSerial()==null||p.width()<320||p.height()<320||p.packageName()==null||!p.packageName().matches("[a-zA-Z][a-zA-Z0-9_.]+")||p.points()==null||!p.points().keySet().containsAll(List.of("exit","debug")))throw new IllegalArgumentException("本机标定不完整");}
    public synchronized Map<String,Object> options(){Map<String,Object> out=new LinkedHashMap<>();out.put("cases",VisibilityEvidence.CASES);
        if(scenes!=null){out.put("games",scenes.games());out.put("apiCases",scenes.cases());out.put("envs",scenes.envs());}
        out.put("notice","起始位置：游戏列表或可识别的大厅。采集期间独占手机，停止后恢复原配置。");try{var p=profile();out.put("profileReady",true);out.put("gameName",p.gameName());out.put("entryText",p.entryText());}catch(Exception e){out.put("profileReady",false);out.put("gameName","");out.put("entryText","");}return out;}
    public boolean hasExecutionOwner(){return activeId!=null||calibrating;}
    public synchronized List<JsonNode> list(){return records.values().stream().sorted(Comparator.comparing((ObjectNode n)->n.path("startedAt").asText()).reversed()).<JsonNode>map(this::view).toList();}
    public synchronized JsonNode get(String id){return view(record(id));}
    public record DeleteResult(boolean deleted,boolean cleanupPending){}
    public synchronized DeleteResult delete(String id,long revision){
        idle();
        if(id==null||!id.matches("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"))
            throw new IllegalArgumentException("无效的运行记录");
        ObjectNode n=records.get(id);
        if(n==null)return new DeleteResult(true,false); // 响应丢失后重试同一ID不会误删别的记录。
        if(revision!=n.path("revision").asLong())throw new IllegalStateException("记录已更新，请刷新后再删除");
        if(Set.of("RUNNING","STOPPING").contains(n.path("status").asText())
                ||!Set.of("RESTORED","NOT_NEEDED").contains(n.path("restoration").asText())
                ||Set.of("PENDING","FAILED").contains(n.path("sceneCleanup").asText()))
            throw new IllegalStateException("运行中、原配置待恢复或房间待收尾的记录不能删除");
        Path source=root.resolve(id),removed=root.resolve(".deleted-"+id+"-"+UUID.randomUUID());
        if(Files.isSymbolicLink(root)||Files.isSymbolicLink(source)||!Files.isDirectory(source,LinkOption.NOFOLLOW_LINKS))
            throw new IllegalStateException("记录目录异常，未删除");
        try{
            // 先整目录移出有效记录命名空间；清理失败或进程退出也不能复活半条记录。
            try{Files.move(source,removed,StandardCopyOption.ATOMIC_MOVE);}
            catch(AtomicMoveNotSupportedException unsupported){Files.move(source,removed);}
        }catch(java.io.IOException failure){throw new IllegalStateException("无法移除记录，原记录保持",failure);}
        records.remove(id);
        try(var paths=Files.walk(removed)){
            for(Path file:paths.sorted(Comparator.reverseOrder()).toList())Files.delete(file); // 默认不跟随符号链接。
            return new DeleteResult(true,false);
        }catch(java.io.IOException failure){return new DeleteResult(true,true);}
    }
    private ObjectNode record(String id){ObjectNode n=records.get(id);if(n==null)throw new IllegalArgumentException("显隐记录不存在");return n;}
    private static boolean resumeCandidate(ObjectNode n){
        if(!n.hasNonNull("resumeFingerprint")||!Set.of("FAILED","STOPPED","INTERRUPTED").contains(n.path("status").asText())
                ||!Set.of("RESTORED","NOT_NEEDED").contains(n.path("restoration").asText())
                ||Set.of("PENDING","FAILED").contains(n.path("sceneCleanup").asText())
                ||!n.path("originalSettings").isObject()||!n.path("originalConfig").isObject())return false;
        if(n.hasNonNull("stopAt")&&!Instant.parse(n.path("stopAt").asText()).isAfter(Instant.now()))return false;
        if(n.path("games").size()>1)
            for(var game:n.path("games"))if(!n.path("recoveryGames").path(game.path("id").asText()).path("originalConfig").isObject())return false;
        for(var row:n.path("results"))for(String v:List.of("baseline","hidden"))if(!row.path(v).path("fileDigests").isObject())return true;
        return false;
    }
    private ObjectNode view(ObjectNode n){
        ObjectNode out=n.deepCopy();
        out.remove(List.of("profile","deviceSerial","originalConfig","originalSettings","recoveryGames","resumeFingerprint"));
        boolean eligible=resumeCandidate(n);out.put("resumeEligible",eligible);
        if(eligible)out.put("resumeDeviceSerial",n.path("deviceSerial").asText());
        return out;
    }
    private synchronized void update(String id,Consumer<ObjectNode> change){ObjectNode n=record(id).deepCopy();change.accept(n);n.put("revision",n.path("revision").asLong()+1);persist(n);records.put(id,n);}
    private void persist(ObjectNode n){try{Path dir=root.resolve(n.path("id").asText());Files.createDirectories(dir);Path tmp=dir.resolve("run.json.tmp");Files.writeString(tmp,json.writerWithDefaultPrettyPrinter().writeValueAsString(n));try{Files.move(tmp,dir.resolve("run.json"),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);}catch(AtomicMoveNotSupportedException e){Files.move(tmp,dir.resolve("run.json"),StandardCopyOption.REPLACE_EXISTING);}}catch(Exception e){throw new IllegalStateException("保存显隐进度失败",e);}}
    private void idle(){if(closing||hasExecutionOwner())throw new IllegalStateException("显隐任务尚未收尾");var a=activity.getIfAvailable();if(a!=null&&a.busy())throw new IllegalStateException("平台还有活动任务，请先正常停止并等待收尾");if(jdbc.queryForObject("SELECT COUNT(*) FROM walkthrough_run WHERE status='RUNNING'",Integer.class)>0)throw new IllegalStateException("功能走查正在进行，请先暂停");}
    public synchronized JsonNode start(Start input) {
        idle();if(records.values().stream().anyMatch(n->Set.of("PENDING","FAILED").contains(n.path("restoration").asText())||Set.of("PENDING","FAILED").contains(n.path("sceneCleanup").asText())))throw new IllegalStateException("存在待恢复的原配置，请先恢复该记录");
        if(input==null||input.deviceSerial()==null||input.caseIds()==null||input.caseIds().isEmpty()||input.caseIds().size()>VisibilityEvidence.CASES.size()||new HashSet<>(input.caseIds()).size()!=input.caseIds().size())throw new IllegalArgumentException("请选择有效测试组和设备");
        if(input.stopAt()!=null&&(!input.stopAt().isAfter(Instant.now())||input.stopAt().isAfter(Instant.now().plusSeconds(86400))))
            throw new IllegalArgumentException("本轮截止时间须在未来24小时内");
        var cases=VisibilityEvidence.CASES.stream().filter(c->input.caseIds().contains(c.id())).toList();
        if(cases.size()!=input.caseIds().size())throw new IllegalArgumentException("不支持的测试组");
        var plans=scenes==null?gamePlans(input,cases):scenes.freezeTogether(()->gamePlans(input,cases));
        var first=plans.getFirst();
        boolean multi=plans.size()>1;
        String id=UUID.randomUUID().toString();
        ObjectNode n=json.createObjectNode();
        n.put("id",id);n.put("revision",0);n.put("status","RUNNING");n.put("attempt",1);
        n.put("resumeFingerprint",VisibilityResume.fingerprint(json,plans,cases));
        n.put("gameName",multi?plans.size()+" 款游戏":first.profile().gameName());
        n.put("deviceSerial",input.deviceSerial());n.set("profile",json.valueToTree(first.profile()));
        n.put("startedAt",Instant.now().toString());n.putNull("endedAt");n.put("stage","保存原始配置");
        n.put("notice","");n.put("restoration","NOT_NEEDED");n.set("selectedCases",json.valueToTree(input.caseIds()));
        var games=n.putArray("games");
        for(var target:plans){
            if(target.game()!=null)games.addObject().put("id",target.gameId()).put("name",target.game().name());
            if(multi){
                ObjectNode snapshot=n.withObject("/recoveryGames").putObject(target.gameId().toString());
                snapshot.set("profile",json.valueToTree(target.profile()));
            }
        }
        ArrayNode results=n.putArray("results");
        for(var c:cases) for(var target:plans){
            var row=results.addObject();row.put("id",target.prefix(multi)+c.id());row.put("caseId",c.id());row.put("name",c.name());
            if(target.game()!=null){row.put("gameId",target.gameId());row.put("gameName",target.game().name());}
            row.set("fields",json.valueToTree(c.fields()));row.put("scene",c.scene());row.put("status","PENDING");row.put("error","");
            row.putNull("baseline");row.putNull("hidden");row.put("verdict","PENDING");row.put("note","");
        }
        if(!multi&&first.game()!=null){n.put("gameId",first.gameId());n.set("gameConfiguration",json.valueToTree(first.game()));}
        if(first.plans()!=null){
            var scene=first.plans().scene();
            n.put("interfaceSource","VISIBILITY_PRIVATE");n.put("interfaceGroupId",scene.groupId());
            n.put("interfaceEnvId",scene.cleanup().environment().envId());n.put("interfaceEnvName",scene.cleanup().environment().envName());
            if(!multi && first.plans().room()!=null){
                var room=first.plans().room();var actors=n.putObject("sceneRoster");
                actors.put("selfUid",room.selfUid());actors.set("otherUids",json.valueToTree(room.otherUids()));
                if(room.runawayUid()!=null)actors.put("runawayUid",room.runawayUid());
            }
        }
        if(input.stopAt()!=null)n.put("stopAt",input.stopAt().toString());
        n.set("attemptStartedAt",n.path("startedAt"));
        persist(n);records.put(id,n);launch(id,()->execute(id,plans,cases,input.stopAt(),1,Set.of()));return view(n);
    }
    public synchronized JsonNode resume(String id,long expectedRevision,boolean confirmed,String deviceSerial) {
        calibrationIdle();ObjectNode old=record(id);
        if(!confirmed||expectedRevision!=old.path("revision").asLong())throw new IllegalStateException("请刷新并确认续跑当前批次");
        if(!resumeCandidate(old))throw new IllegalStateException("该记录尚未安全收尾、没有完整续跑快照、已到截止时间或已完成");
        if(!old.path("deviceSerial").asText().equals(deviceSerial))throw new IllegalArgumentException("请选择原批次使用的同一设备");
        var ids=new ArrayList<Long>();old.path("games").forEach(g->ids.add(g.path("id").asLong()));
        var selected=new ArrayList<String>();old.path("selectedCases").forEach(c->selected.add(c.asText()));
        var cases=VisibilityEvidence.CASES.stream().filter(c->selected.contains(c.id())).toList();
        Instant stopAt=old.hasNonNull("stopAt")?Instant.parse(old.path("stopAt").asText()):null;
        var request=new Start(deviceSerial,selected,null,new VisibilityScenes.Setup(null,null,null,null,null,null,null,true),stopAt,ids.isEmpty()?null:ids);
        java.util.function.Supplier<List<GamePlan>> snapshot=()->{
            var frozen=gamePlans(request,cases);
            String stored=old.path("resumeFingerprint").asText();
            boolean matched=stored.startsWith("v2:")
                    ? stored.equals(VisibilityResume.fingerprint(json,frozen,cases))
                    : VisibilityLegacyDigest.matches(json,frozen,cases,stored,envId->scenes.environmentPrefixSizes(envId));
            if(!matched)throw new IllegalStateException("游戏标签、标定、接口组或环境已变化，无法沿用这批证据");
            return frozen;
        };
        var plans=scenes==null?snapshot.get():scenes.freezeTogether(snapshot);
        Set<String> skip=new HashSet<>();
        for(var row:old.path("results"))for(String variant:List.of("baseline","hidden")){
            JsonNode e=row.path(variant),hashes=e.path("fileDigests");
            if(!(e instanceof ObjectNode object)||!hashes.isObject())continue;
            try {
                if(VisibilityResume.seal(json,name->file(id,name),row.path("id").asText(),variant,object).equals(hashes))
                    skip.add(row.path("id").asText()+"/"+variant);
            } catch(IllegalArgumentException|IllegalStateException damaged){ /* 缺损证据保留在原尝试中，重采此变体。 */ }
        }
        int attempt=old.path("attempt").asInt(1)+1;
        update(id,n->{
            var previous=n.withArray("previousAttempts").addObject();previous.put("attempt",attempt-1);
            previous.set("startedAt",n.path("attemptStartedAt"));previous.set("endedAt",n.path("endedAt"));
            previous.set("status",n.path("status"));previous.set("notice",n.path("notice"));
            var failed=previous.putArray("failedResults");var replaced=previous.putArray("priorResults");
            for(var row:n.path("results")){
                String key=row.path("id").asText();
                if(!skip.contains(key+"/baseline")||!skip.contains(key+"/hidden"))replaced.add(row.deepCopy());
                if(row.path("status").asText().equals("FAILED")||!row.path("error").asText("").isBlank())
                    failed.addObject().put("id",key).put("status",row.path("status").asText()).put("error",row.path("error").asText());
            }
            n.put("attempt",attempt);n.put("attemptStartedAt",Instant.now().toString());n.putNull("endedAt");
            n.put("status","RUNNING");n.put("stage","续跑前核对设备原配置");n.put("notice","");
        });
        launch(id,()->execute(id,plans,cases,stopAt,attempt,Set.copyOf(skip)));return get(id);
    }
    private void launch(String id,Runnable task){cancelled.set(false);activeId=id;worker=new Thread(()->{try{task.run();}finally{activeId=null;}},"ui-visibility-"+id.substring(0,8));worker.start();}
    private ObjectNode result(ObjectNode run,String id){for(JsonNode n:run.path("results"))if(id.equals(n.path("id").asText()))return (ObjectNode)n;throw new IllegalArgumentException("测试组不存在");}
    private void stage(String id,String s){update(id,n->n.put("stage",s));}
    private void write(String id,String name,Object value){try{Files.writeString(root.resolve(id).resolve(name),value instanceof String s?s:json.writerWithDefaultPrettyPrinter().writeValueAsString(value));}catch(Exception e){throw new IllegalStateException("保存证据失败",e);}}
    private void sendScene(String id, GamePlan target, String phase, List<VisibilityScenes.Bound> steps, Runnable check) {
        scenes.send(steps,target.plans().scene(),check,s->stage(id,target.profile().gameName()+" · "+s),receipt->update(id,n->{
            ObjectNode row=json.valueToTree(receipt);
            row.put("phase",phase);row.set("batchAttempt",n.path("attempt"));row.put("time",Instant.now().toString());
            row.put("gameId",target.gameId());row.put("gameName",target.profile().gameName());n.withArray("sceneApiSteps").add(row);
        }));
    }

    VisibilityDevice createDevice(VisibilityDevice.Profile profile,Path dir,Runnable check,Consumer<String> progress){
        return new VisibilityDevice(adb,profile.deviceSerial(),profile,dir,check,progress);
    }

    private void execute(String id,List<GamePlan> games,List<VisibilityEvidence.Case> cases,Instant stopAt,int attempt,Set<String> skip) {
        new Rounds(id,games,cases,stopAt,attempt,skip).run();
    }

    /** App 配置页在各游戏间共用；驱动、接口快照、原始配置日志及证据分别绑定到游戏。 */
    private final class Rounds {
        final String id;
        final List<GamePlan> games;
        final List<VisibilityEvidence.Case> cases;
        final List<String> fields;
        final Instant stopAt;
        final boolean multi;
        final Map<GamePlan,VisibilityDevice> drivers=new LinkedHashMap<>();
        final Map<GamePlan,JsonNode> originals=new LinkedHashMap<>();
        Map<String,Boolean> originalSettings,verifiedSettings;
        VisibilityDevice active;
        boolean dirty,restoring;
        String current;

        final int attempt;
        final Set<String> skip;
        String phaseLabel="读取原始配置",roundLabel="";
        String attemptPrefix(){return attempt==1?"":"a"+attempt+"-";}
        Rounds(String id,List<GamePlan> games,List<VisibilityEvidence.Case> cases,Instant stopAt,int attempt,Set<String> skip){
            this.attempt=attempt;this.skip=skip;
            this.id=id;this.games=games;this.cases=cases;this.stopAt=stopAt;
            multi=games.size()>1;fields=VisibilityEvidence.fieldsFor(cases.stream().map(VisibilityEvidence.Case::id).toList());
            for(var game:games){
                var profile=game.profile();
                var driver=createDevice(profile,root.resolve(id),this::check,s->stage(id,profile.gameName()+" · "+s));
                driver.fields=fields;drivers.put(game,driver);
            }
            active=drivers.get(games.getFirst());
        }

        void check(){
            if(!restoring&&(cancelled.get()||stopAt!=null&&!Instant.now().isBefore(stopAt)))throw new Cancelled();
        }

        void run(){
            String terminal="COMPLETED",notice="";
            try {
                saveOriginals();
                if(attempt>1)update(id,n->{
                    for(JsonNode child:n.path("results")){
                        ObjectNode row=(ObjectNode)child;
                        String key=row.path("id").asText();
                        boolean normal=skip.contains(key+"/baseline"),hidden=skip.contains(key+"/hidden");
                        if(normal&&hidden)continue;
                        if(!normal)row.putNull("baseline");if(!hidden)row.putNull("hidden");
                        row.put("status",normal||hidden?"PARTIAL":"PENDING");row.put("error","");
                        row.put("verdict","PENDING");row.put("note","");
                    }
                });
                for(var c:cases){
                    round(c,false);
                    round(c,true);
                }
                current=null;
                restoreConfiguration(cases.getLast().id()+"-restore",false);
            } catch(Cancelled cancelledTask) {
                if(current!=null)update(id,n->result(n,current).put("status","STOPPED"));
                terminal="STOPPED";notice=stopAt!=null&&!Instant.now().isBefore(stopAt)?"到达本轮截止时间，保留已采证据":"已停止后续采集，保留已采证据";
            } catch(Exception failure) {
                terminal="FAILED";notice=phaseLabel+"："+safe(failure);
                if(current!=null)update(id,n->{ObjectNode row=result(n,current);row.put("status","FAILED");row.put("error",safe(failure));});
            } finally {
                restoring=true;
                try {
                    if(dirty)restoreConfiguration("finally-restore",true);
                    active.finish();
                } catch(Exception cleanup) {
                    terminal=dirty?"RESTORE_FAILED":"FAILED";
                    notice+=(notice.isBlank()?"":"；")+"收尾未完成："+safe(cleanup);
                    if(dirty)update(id,n->n.put("restoration","FAILED"));
                }
                String status=terminal,message=notice;
                update(id,n->{n.put("status",status);n.put("notice",message);n.put("stage",status.equals("COMPLETED")?"证据采集完成，等待人工验收":"任务已停止");n.put("endedAt",Instant.now().toString());});
            }
        }

        void saveOriginals(){
            originalSettings=configure(id,active,attemptPrefix()+"original",null);
            if(attempt>1){
                if(!record(id).path("originalSettings").equals(json.valueToTree(originalSettings)))
                    throw new IllegalStateException("当前手机显隐开关与原批次不同，未改动配置");
            }else update(id,n->n.set("originalSettings",json.valueToTree(originalSettings)));
            for(var game:games){
                active=drivers.get(game);check();phaseLabel=game.profile().gameName()+" · 读取原始配置";stage(id,phaseLabel);
                var cfg=active.waitConfig(active.enter()).value();
                if(!VisibilityEvidence.targetValues(cfg,fields).equals(originalSettings))throw new IllegalStateException(game.profile().gameName()+"：配置页与本轮配置日志不一致，未开始修改");
                originals.put(game,cfg);
                if(attempt>1){
                    var old=record(id);
                    var saved=multi?old.path("recoveryGames").path(game.gameId().toString()).path("originalConfig"):old.path("originalConfig");
                    if(!saved.equals(cfg))throw new IllegalStateException("当前游戏完整原配置与原批次不同，未开始续采");
                }else{
                    if(game==games.getFirst())update(id,n->n.set("originalConfig",cfg));
                    if(multi)update(id,n->((ObjectNode)n.path("recoveryGames").get(game.gameId().toString())).set("originalConfig",cfg));
                }
                write(id,attemptPrefix()+game.prefix(multi)+"original-config.json",cfg);active.list();
            }
            verifiedSettings=originalSettings;
        }

        VisibilityDevice configurationDriver(){
            var owner=drivers.get(games.getFirst());
            if(active!=owner)active.list();
            active=owner;return owner;
        }

        void markDirty(){
            if(!dirty)update(id,n->n.put("restoration","PENDING"));
            dirty=true;
        }

        void restoreConfiguration(String phase,boolean force){
            phaseLabel="恢复共享原配置";stage(id,phaseLabel);
            var changes=force?originalSettings:settingChanges(verifiedSettings,originalSettings);
            if(!changes.isEmpty())markDirty();
            configure(id,configurationDriver(),phase,changes);
            for(var game:games){
                active=drivers.get(game);
                phaseLabel=game.profile().gameName()+" · 验证恢复后的配置";
                verifyRestored(id,active,originals.get(game),attemptPrefix()+game.prefix(multi));
            }
            dirty=false;update(id,n->n.put("restoration","RESTORED"));
        }

        void round(VisibilityEvidence.Case c,boolean hidden){
            check();current=null;
            String variant=hidden?"hidden":"baseline";
            var pending=games.stream().filter(g->!skip.contains(g.prefix(multi)+c.id()+"/"+variant)).toList();
            if(pending.isEmpty())return;
            var expected=new LinkedHashMap<String,Boolean>();
            for(var field:fields)expected.put(field,hidden&&c.fields().contains(field));
            var changes=settingChanges(verifiedSettings,expected);
            phaseLabel=c.name()+(hidden?" · 设置隐藏配置":" · 设置正常显示配置");stage(id,phaseLabel);
            if(!changes.isEmpty())markDirty();
            verifiedSettings=null;
            configure(id,configurationDriver(),attemptPrefix()+c.id()+"-"+variant,changes);
            Map<String,Boolean> observed=null;boolean agrees=true;
            for(var game:pending){
                check();current=game.prefix(multi)+c.id();active=drivers.get(game);
                roundLabel=game.profile().gameName()+" · "+c.name()+" · "+(hidden?"隐藏":"正常显示");
                phaseLabel=roundLabel+" · 进入游戏核对配置";
                update(id,n->{result(n,current).put("status","COLLECTING");n.put("stage",phaseLabel);});
                ObjectNode evidence=capture(game,c,variant,expected);
                var actual=new LinkedHashMap<String,Boolean>();
                for(var field:fields)actual.put(field,evidence.path("actual").get(field).booleanValue());
                if(observed!=null&&!observed.equals(actual))agrees=false;
                observed=actual;
                if(!sceneCase(c))update(id,n->result(n,current).set(variant,evidence));
                phaseLabel=roundLabel+" · 返回列表并核对证据";
                active.list();
                evidence.set("fileDigests",VisibilityResume.seal(json,name->file(id,name),current,variant,evidence));
                update(id,n->{var row=result(n,current);row.set(variant,evidence);
                    row.put("status",row.path("baseline").has("fileDigests")&&row.path("hidden").has("fileDigests")?"CAPTURED":"PARTIAL");});
                current=null;
            }
            verifiedSettings=agrees?observed:null;
        }

        void send(GamePlan game,String phase,VisibilityScenes.Bound request){
            sendScene(id,game,phase,List.of(request),this::check);
        }
        BigDecimal player(GamePlan game,String phase,VisibilityScenes.Bound request, VisibilityDevice.PlayerAction action,String pid){
            phaseLabel=roundLabel+" · "+action.label;
            String uid=game.plans().room().selfUid();active.requireSelfIdentity(pid,uid);
            BigDecimal edge=active.clock();send(game,phase,request);active.waitSelfState(edge,pid,uid,action);
            return edge;
        }

        ObjectNode capture(GamePlan game,VisibilityEvidence.Case c,String variant,Map<String,Boolean> expected){
            var d=active;String base=attemptPrefix()+game.prefix(multi)+c.id()+"-"+variant;
            BigDecimal entered=d.enter();var cfg=d.waitConfig(entered);String pid=cfg.pid();d.hideDebug();
            if(c.scene().equals("SETTINGS"))d.capture(base+"-lobby.png");
            if(!sceneCase(c)){
                d.scene(c.scene(),pid);
                return saveEvidence(game,c,base,entered,entered,pid,expected);
            }
            var scene=game.plans().scene();var room=game.plans().room();
            if(room!=null)d.requireSelfIdentity(pid,room.selfUid());
            update(id,n->{n.put("sceneCleanup","PENDING");n.put("cleanupGameId",game.gameId());n.put("cleanupGameName",game.profile().gameName());});
            boolean cleanupAttempted=false;
            BigDecimal seatEdge=entered;
            RuntimeException primary=null;
            try {
                if(expansionCase(c)||Set.of("JOINED","READY").contains(c.scene())){
                    // 房间签收不明确时，避免再发同一次清理请求。
                    cleanupAttempted=true;
                    send(game,base+"-reset-room",scene.cleanup());cleanupAttempted=false;d.pause(2000);
                    var join=expansionCase(c)?room.selfJoin():room.seatJoin();
                    var joinedAt=player(game,base+"-self-join",join,VisibilityDevice.PlayerAction.JOIN,pid);
                    seatEdge=joinedAt;
                    if(expansionCase(c)){
                        d.waitSelfCaptain(joinedAt,pid,room.selfUid());d.pause(1800);
                        if(c.scene().equals("KICK")||playingCase(c)){
                            if(room.others()!=null){
                                var edge=d.clock();send(game,base+"-others-join",room.others());d.waitPlayers(edge,pid,room.otherUids());d.pause(1800);
                            }
                            d.waitSelfCaptain(joinedAt,pid,room.selfUid());
                        }
                        if(playingCase(c)){
                            var start=d.clock();sendScene(id,game,base+"-start",scene.settle(),this::check);d.waitPlaying(start,pid,room.selfUid());d.pause(5000);
                            if(c.scene().equals("RUNAWAY")){
                                d.waitPlaying(start,pid,room.runawayUid());var edge=d.clock();
                                send(game,base+"-runaway",room.runaway());d.waitRunaway(edge,pid,room.runawayUid());d.pause(3500);
                            }
                            if(c.scene().equals("PLAYING_SETTINGS")){d.capture(base+"-game.png");d.role("gameSettings");d.pause(1200);}
                        }
                    }
                    if(c.scene().equals("READY"))player(game,base+"-ready",room.ready(),VisibilityDevice.PlayerAction.READY,pid);
                } else {
                    var edge=d.clock();seatEdge=edge;
                    var join=c.scene().equals("NON_HOST")?List.of(room.nonHostJoin()):scene.prepare();
                    sendScene(id,game,base+"-prepare",join,this::check);
                    if(c.scene().equals("SETTLED")){
                        sendScene(id,game,base+"-start",scene.settle(),this::check);
                        stage(id,"开始游戏请求已通过，等待10秒");d.pause(10_000);
                        cleanupAttempted=true;send(game,base+"-cleanup",scene.cleanup());
                        update(id,n->n.put("sceneCleanup","VERIFIED"));stage(id,"清理响应码已通过，等待5秒截图");d.pause(5_000);
                    }else {
                        d.waitSelfState(edge,pid,room.selfUid(),VisibilityDevice.PlayerAction.JOIN);
                        d.requirePeerCaptain(edge,pid,scene.peer());
                        player(game,base+"-ready",room.ready(),VisibilityDevice.PlayerAction.READY,pid);
                        d.requirePeerCaptain(edge,pid,scene.peer());
                    }
                }
                ObjectNode evidence=saveEvidence(game,c,base,entered,seatEdge,pid,expected);
                // 先留存画面，再撤销状态。收尾故障也保留已取得的证据。
                update(id,n->result(n,current).set(variant,evidence));
                if(Set.of("READY","NON_HOST").contains(c.scene()))player(game,base+"-cancel-ready",room.cancelReady(),VisibilityDevice.PlayerAction.CANCEL_READY,pid);
                if(Set.of("JOINED","READY","NON_HOST").contains(c.scene()))player(game,base+"-leave",room.leave(),VisibilityDevice.PlayerAction.LEAVE,pid);
                return evidence;
            }catch(RuntimeException failure){
                primary=failure;
                if(cleanupAttempted&&!record(id).path("sceneCleanup").asText().equals("VERIFIED"))update(id,n->n.put("sceneCleanup","FAILED"));
                throw failure;
            }finally{
                if(!cleanupAttempted){
                    try{
                        sendScene(id,game,base+"-cleanup",List.of(scene.cleanup()),()->{});
                        update(id,n->n.put("sceneCleanup","VERIFIED"));
                    }catch(RuntimeException failure){
                        update(id,n->n.put("sceneCleanup","FAILED"));
                        if(primary==null)throw failure;
                        throw new IllegalStateException(safe(primary)+"；房间收尾失败："+safe(failure),primary);
                    }
                }
            }
        }

        ObjectNode saveEvidence(GamePlan game,VisibilityEvidence.Case c,String base,BigDecimal entered,BigDecimal seatEdge,String pid,Map<String,Boolean> expected){
            phaseLabel=roundLabel+" · 关闭调试浮层并截图";stage(id,phaseLabel);
            active.capture(base+".png");String logs=active.logs();var cfg=VisibilityEvidence.config(logs,entered);
            if(cfg==null||!pid.equals(cfg.pid()))throw new IllegalStateException("截图后本轮同进程配置日志不可用");
            if(Set.of("JOINED","READY","NON_HOST").contains(c.scene())){
                String self=game.plans().room().selfUid();
                Boolean seated=VisibilityEvidence.currentValue(logs,seatEdge,pid,self,"mg_common_player_in","isIn");
                Boolean ready=VisibilityEvidence.currentValue(logs,seatEdge,pid,self,"mg_common_player_ready","isReady");
                boolean expectReady=!c.scene().equals("JOINED");
                if(Boolean.FALSE.equals(seated)||Boolean.valueOf(!expectReady).equals(ready)
                        ||VisibilityEvidence.currentFlag(logs,seatEdge,pid,self,"mg_common_player_playing","isPlaying"))
                    throw new IllegalStateException("截图时玩家状态与当前测试场景不符，请查看入座和准备上报");
                if(c.scene().equals("NON_HOST")&&(VisibilityEvidence.currentFlag(logs,seatEdge,pid,self,"mg_common_player_captain","isCaptain")
                        ||Boolean.FALSE.equals(VisibilityEvidence.currentValue(logs,seatEdge,pid,game.plans().scene().peer(),"mg_common_player_captain","isCaptain"))))
                    throw new IllegalStateException("截图时队长状态已变化，未采用此图");
            }
            var actual=VisibilityEvidence.targetValues(cfg.value(),fields);
            var issues=VisibilityEvidence.compare(cfg.value(),originals.get(game),expected);
            ObjectNode e=json.createObjectNode();
            e.put("screenshot",base+".png");e.put("configFile",base+".json");e.put("logFile",base+".log");e.put("capturedAt",Instant.now().toString());
            e.put("configStatus",issues.isEmpty()?"MATCH":"MISMATCH");e.set("issues",json.valueToTree(issues));e.set("expected",json.valueToTree(expected));e.set("actual",json.valueToTree(actual));
            boolean menu=Set.of("SETTINGS","PLAYING_SETTINGS").contains(c.scene());
            e.put("debugHidden",true);e.put("sceneVerified",!menu);
            e.put("sceneNote",menu?"已点击对应游戏的标定入口，菜单展开及控件显隐由截图核对":c.scene().equals("SETTLED")?"已按顺序执行入座、开局、清理和等待，结算画面由人工核对":sceneCase(c)?"已通过接口构造场景并核对玩家状态，画面由人工核对":"本轮游戏加载及配置日志已核对");
            if(menu)e.set("extraScreenshots",json.valueToTree(List.of(base+(c.scene().equals("SETTINGS")?"-lobby.png":"-game.png"))));
            if(sceneCase(c)){
                write(id,base+"-scene.log",VisibilityEvidence.sceneEvidence(logs,entered,pid));e.put("sceneLogFile",base+"-scene.log");
                var room=game.plans().room();
                if(room!=null){e.put("selfUid",room.selfUid());if(room.runawayUid()!=null)e.put("runawayUid",room.runawayUid());}
            }
            write(id,base+".json",cfg.value());write(id,base+".log",cfg.evidence());return e;
        }
    }
    static Map<String,Boolean> settingChanges(Map<String,Boolean> verified,Map<String,Boolean> desired){
        Map<String,Boolean> changes=new LinkedHashMap<>();
        for(var e:desired.entrySet())if(verified==null||!Objects.equals(verified.get(e.getKey()),e.getValue()))changes.put(e.getKey(),e.getValue());
        // 已实测当前宿主重开配置页会把 captain 的值误带入 kickout 控件。
        // 队长发生变化时强制同时核对并恢复踢人开关，不能只依赖上一轮日志做差量。
        if(changes.containsKey("lobby_player_captain_icon") && desired.containsKey("lobby_player_kickout_icon"))
            changes.put("lobby_player_kickout_icon",desired.get("lobby_player_kickout_icon"));
        return changes;
    }
    private Map<String,Boolean> configure(String id,VisibilityDevice d,String phase,Map<String,Boolean> desired){
        long started=System.nanoTime();Map<String,Long> before=d.metrics();boolean completed=false;
        try{var result=d.settings(desired,x->{});completed=true;return result;}
        finally{
            ObjectNode timing=json.createObjectNode();timing.put("phase",phase);timing.put("elapsedMs",(System.nanoTime()-started)/1_000_000);
            timing.put("requestedFields",desired==null?d.fields.size():desired.size());timing.put("completed",completed);
            d.metrics().forEach((key,value)->timing.put(key,value-before.getOrDefault(key,0L)));
            update(id,n->n.withArray("configurationOperations").add(timing));
        }
    }
    private void verifyRestored(String id,VisibilityDevice d,JsonNode original,String prefix) {
        BigDecimal edge=d.enter();
        var actual=d.waitConfig(edge);
        write(id,prefix+"restored-config.json",actual.value());
        if(!original.equals(actual.value()))throw new IllegalStateException(d.profile.gameName()+"：恢复后配置与本游戏原始日志不一致");
        d.list();
    }
    public synchronized JsonNode stop(String id){record(id);if(id.equals(activeId)&&Set.of("RUNNING","STOPPING").contains(record(id).path("status").asText())){cancelled.set(true);update(id,n->{n.put("status","STOPPING");n.put("stage","正在停止；等待当前操作结束并恢复原配置");});}return get(id);}
    private record RecoveryTarget(String prefix,VisibilityDevice.Profile profile,JsonNode original){}
    private RecoveryTarget recoveryTarget(ObjectNode state,String prefix,JsonNode stored,List<String> fields) {
        var p=json.convertValue(stored.path("profile"),VisibilityDevice.Profile.class);
        validate(p);
        JsonNode original=stored.path("originalConfig");
        if(!original.isObject()||!state.path("originalSettings").isObject())throw new IllegalStateException("没有完整原配置，不能自动恢复");
        var expected=VisibilityEvidence.targetValues(original,fields);
        if(!state.path("originalSettings").equals(json.valueToTree(expected)))throw new IllegalStateException("原始设置与原配置日志矛盾，未操作设备");
        return new RecoveryTarget(prefix,p,original);
    }
    public synchronized JsonNode restore(String id){
        idle();ObjectNode n=record(id);
        if(!Set.of("PENDING","FAILED").contains(n.path("restoration").asText()))throw new IllegalArgumentException("该记录没有待恢复配置");
        List<String> selected=new ArrayList<>();n.path("selectedCases").forEach(c->selected.add(c.asText()));
        var fields=VisibilityEvidence.fieldsFor(selected);
        List<RecoveryTarget> targets=new ArrayList<>();
        if(n.path("games").size()>1){
            if(n.path("recoveryGames").size()!=n.path("games").size())throw new IllegalStateException("缺少逐游戏原配置证据，未操作设备");
            var ids=new HashSet<Long>();
            for(var game:n.path("games")){
                long gameId=game.path("id").asLong();
                if(gameId<=0||!ids.add(gameId))throw new IllegalStateException("恢复记录游戏标识无效");
                var target=recoveryTarget(n,"g"+gameId+"-",n.path("recoveryGames").path(Long.toString(gameId)),fields);
                if(!target.profile().entryText().equals(game.path("name").asText())||
                        !target.profile().deviceSerial().equals(n.path("deviceSerial").asText()))throw new IllegalStateException("游戏恢复证据与设备或入口不匹配");
                targets.add(target);
            }
        }else targets.add(recoveryTarget(n,"",n,fields));
        var desired=json.convertValue(n.path("originalSettings"),new com.fasterxml.jackson.core.type.TypeReference<Map<String,Boolean>>(){});
        update(id,v->{
            var previous=v.withArray("recoveryHistory").addObject();
            previous.set("status",v.path("status"));previous.set("notice",v.path("notice"));previous.set("endedAt",v.path("endedAt"));
            v.put("status","RUNNING");v.put("stage","显式恢复原配置");
        });
        launch(id,()->{
            try{
                for(var target:targets){
                    var p=target.profile();
                    var d=createDevice(p,root.resolve(id),()->{},s->stage(id,s));
                    d.fields=fields;
                    if(target==targets.getFirst())configure(id,d,"explicit-restore",desired);
                    verifyRestored(id,d,target.original(),target.prefix());
                    if(target==targets.getLast())d.finish();
                }
                update(id,v->{v.put("status","STOPPED");v.put("restoration","RESTORED");v.put("stage","原配置已恢复，未自动续测");v.put("notice","");});
            } catch(Exception e){
                update(id,v->{v.put("status","RESTORE_FAILED");v.put("restoration","FAILED");v.put("notice",safe(e));});
            }
        });
        return get(id);
    }
    public synchronized JsonNode review(String id,Review review){if(hasExecutionOwner())throw new IllegalStateException("采集中请等待再保存人工结论");ObjectNode n=record(id);if(review==null||review.expectedRevision!=n.path("revision").asLong())throw new IllegalStateException("记录已更新，请刷新后再保存");if(!Set.of("PASS","FAIL","UNKNOWN","PENDING").contains(review.verdict)||review.note!=null&&review.note.length()>4000)throw new IllegalArgumentException("人工结论或备注无效");ObjectNode r=result(n,review.caseId);if("PASS".equals(review.verdict)){for(String variant:List.of("baseline","hidden")){JsonNode e=r.path(variant);if(!e.isObject()||e.path("screenshot").asText().isBlank())throw new IllegalArgumentException("缺少两轮截图，不能判通过");try{if(javax.imageio.ImageIO.read(file(id,e.path("screenshot").asText()).toFile())==null)throw new IllegalArgumentException("截图不可读");}catch(java.io.IOException ex){throw new IllegalArgumentException("截图不可读，不能判通过");}}}update(id,v->{ObjectNode target=result(v,review.caseId);target.put("verdict",review.verdict);target.put("note",Objects.toString(review.note,""));});return get(id);}
    public synchronized Path file(String id,String file){record(id);if(!file.matches("(?:a[1-9][0-9]*-)?(?:g[1-9][0-9]{0,18}-)?(?:(?:join|ready|start|setting|help|cancelReady|settlement|settleClose|settleAgain|lobbyInfo|captain|kick|lobbyRule|gameSetting|gameHelp|background|logo|runaway)-(?:baseline|hidden)(?:-(?:lobby|game|scene))?\\.(?:png|json|log)|(?:original|restored)-config\\.json)"))throw new IllegalArgumentException("不允许读取该文件");Path p=root.resolve(id).resolve(file);if(Files.isSymbolicLink(root)||Files.isSymbolicLink(root.resolve(id))||!Files.isRegularFile(p,LinkOption.NOFOLLOW_LINKS))throw new IllegalArgumentException("证据文件不存在");return p;}
    private static String safe(Exception e){return Objects.toString(e.getMessage(),e.getClass().getSimpleName());}
    private static final class Cancelled extends RuntimeException {}
    @PreDestroy public void shutdown(){closing=true;cancelled.set(true);Thread t=worker;if(t!=null&&t.isAlive())try{t.join(120000);}catch(InterruptedException e){Thread.currentThread().interrupt();}}
}
