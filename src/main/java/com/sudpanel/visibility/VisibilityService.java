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
    public record Start(String deviceSerial,List<String> caseIds,Long gameId,VisibilityScenes.Setup setup,Instant stopAt) {
        public Start(String deviceSerial,List<String> caseIds){this(deviceSerial,caseIds,null,null,null);}
        public Start(String deviceSerial,List<String> caseIds,Long gameId,VisibilityScenes.Setup setup){this(deviceSerial,caseIds,gameId,setup,null);}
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
    private static boolean sceneCase(VisibilityEvidence.Case c){return Set.of("NON_HOST","SETTLED").contains(c.scene())||expansionCase(c);}
    private static boolean playingCase(VisibilityEvidence.Case c){return Set.of("PLAYING","PLAYING_SETTINGS","RUNAWAY").contains(c.scene());}
    private VisibilityDevice.Profile gameProfile(VisibilityDevice.Profile base,VisibilityScenes.Game game){
        if(game==null)return base;
        if(!Files.exists(profileFile.resolveSibling("ui-visibility-"+game.id()+".json"),LinkOption.NOFOLLOW_LINKS)&&game.name().equals(base.entryText()))return base;
        try {
            Path f=profileFile.resolveSibling("ui-visibility-"+game.id()+".json");
            var p=json.readValue(Files.readString(f),VisibilityDevice.Profile.class);validate(p);
            if(!p.entryText().equals(game.name()))throw new IllegalArgumentException("游戏标定与入口不匹配");
            return p;
        } catch(java.io.IOException absent){throw new IllegalArgumentException("该游戏尚无可验证的按钮布局，先使用已标定的游戏");}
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
                if(Set.of("RUNNING","STOPPING").contains(n.path("status").asText())){n.put("status","INTERRUPTED");n.put("stage","平台重启，未自动续跑");n.put("notice","请核对手机位置后恢复原配置；恢复前不能开始新任务");persist(n);}
            }}
        }catch(Exception e){throw new IllegalStateException("UI 显隐记录不可读，未覆盖已有证据",e);}
    }
    private VisibilityDevice.Profile profile(){try {var p=json.readValue(Files.readString(profileFile),VisibilityDevice.Profile.class);validate(p);return p;}catch(Exception e){throw new IllegalArgumentException("尚未完成本机游戏布局标定，不能开始自动点击",e);}}
    private static void validate(VisibilityDevice.Profile p){if(p==null||p.gameName()==null||p.entryText()==null||p.deviceSerial()==null||p.width()<320||p.height()<320||p.packageName()==null||!p.packageName().matches("[a-zA-Z][a-zA-Z0-9_.]+")||p.points()==null||!p.points().keySet().containsAll(List.of("exit","debug")))throw new IllegalArgumentException("本机标定不完整");}
    public synchronized Map<String,Object> options(){Map<String,Object> out=new LinkedHashMap<>();out.put("cases",VisibilityEvidence.CASES);
        if(scenes!=null){out.put("games",scenes.games());out.put("apiCases",scenes.cases());out.put("envs",scenes.envs());}
        out.put("notice","手机可停在已标定应用的游戏列表或可识别的游戏大厅，开始时会确认返回列表。任务期间请勿操作手机；停止会先恢复原配置。");try{var p=profile();out.put("profileReady",true);out.put("gameName",p.gameName());out.put("entryText",p.entryText());}catch(Exception e){out.put("profileReady",false);out.put("gameName","");out.put("entryText","");}return out;}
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
    private ObjectNode view(ObjectNode n){ObjectNode out=n.deepCopy();out.remove(List.of("profile","deviceSerial","originalConfig","originalSettings"));return out;}
    private synchronized void update(String id,Consumer<ObjectNode> change){ObjectNode n=record(id).deepCopy();change.accept(n);n.put("revision",n.path("revision").asLong()+1);persist(n);records.put(id,n);}
    private void persist(ObjectNode n){try{Path dir=root.resolve(n.path("id").asText());Files.createDirectories(dir);Path tmp=dir.resolve("run.json.tmp");Files.writeString(tmp,json.writerWithDefaultPrettyPrinter().writeValueAsString(n));try{Files.move(tmp,dir.resolve("run.json"),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);}catch(AtomicMoveNotSupportedException e){Files.move(tmp,dir.resolve("run.json"),StandardCopyOption.REPLACE_EXISTING);}}catch(Exception e){throw new IllegalStateException("保存显隐进度失败",e);}}
    private void idle(){if(closing||hasExecutionOwner())throw new IllegalStateException("显隐任务尚未收尾");var a=activity.getIfAvailable();if(a!=null&&a.busy())throw new IllegalStateException("平台还有活动任务，请先正常停止并等待收尾");if(jdbc.queryForObject("SELECT COUNT(*) FROM walkthrough_run WHERE status='RUNNING'",Integer.class)>0)throw new IllegalStateException("功能走查正在进行，请先暂停");}
    public synchronized JsonNode start(Start input) {
        idle();if(records.values().stream().anyMatch(n->Set.of("PENDING","FAILED").contains(n.path("restoration").asText())||Set.of("PENDING","FAILED").contains(n.path("sceneCleanup").asText())))throw new IllegalStateException("存在待恢复的原配置，请先恢复该记录");
        if(input==null||input.deviceSerial()==null||input.caseIds()==null||input.caseIds().isEmpty()||input.caseIds().size()>VisibilityEvidence.CASES.size()||new HashSet<>(input.caseIds()).size()!=input.caseIds().size())throw new IllegalArgumentException("请选择有效测试组和设备");
        if(input.stopAt()!=null&&(!input.stopAt().isAfter(Instant.now())||input.stopAt().isAfter(Instant.now().plusSeconds(86400))))
            throw new IllegalArgumentException("本轮截止时间须在未来24小时内");
        var game=input.gameId()==null?null:scenes.game(input.gameId());
        var cases=VisibilityEvidence.CASES.stream().filter(c->input.caseIds().contains(c.id())).toList();
        boolean external=cases.stream().anyMatch(VisibilityService::sceneCase);
        var plans=external?scenes.prepareAll(game,input.setup(),cases.stream().anyMatch(c->c.scene().equals("SETTLED")||playingCase(c)),
                input.caseIds().contains("cancelReady"),cases.stream().anyMatch(VisibilityService::expansionCase),input.caseIds().contains("runaway")):null;
        var scene=plans==null?null:plans.scene();var room=plans==null?null:plans.room();
        if(input.caseIds().contains("kick")&&room.others()==null)throw new IllegalArgumentException("踢人标识需至少一名其它玩家，请在标签配置人机数量");
        var p=gameProfile(profile(),game);if(!p.deviceSerial().equals(input.deviceSerial()))throw new IllegalArgumentException("当前设备与本机布局标定不一致");
        if(cases.stream().anyMatch(c->c.scene().equals("SETTINGS"))&&!p.points().containsKey("settings"))throw new IllegalArgumentException("请先在游戏标签标定大厅设置入口");
        if(cases.stream().anyMatch(c->c.scene().equals("PLAYING_SETTINGS"))&&!p.points().containsKey("gameSettings"))throw new IllegalArgumentException("该游戏尚未标定对局内设置入口");
        Set<String> allowed=new HashSet<>();VisibilityEvidence.CASES.forEach(c->allowed.add(c.id()));if(!allowed.containsAll(input.caseIds()))throw new IllegalArgumentException("不支持的测试组");
        String id=UUID.randomUUID().toString();ObjectNode n=json.createObjectNode();n.put("id",id);n.put("revision",0);n.put("status","RUNNING");n.put("gameName",p.gameName());n.put("deviceSerial",input.deviceSerial());n.set("profile",json.valueToTree(p));n.put("startedAt",Instant.now().toString());n.putNull("endedAt");n.put("stage","保存原始配置");n.put("notice","");n.put("restoration","NOT_NEEDED");n.set("selectedCases",json.valueToTree(input.caseIds()));
        ArrayNode results=n.putArray("results");for(var c:VisibilityEvidence.CASES)if(input.caseIds().contains(c.id())){var r=results.addObject();r.put("id",c.id());r.put("name",c.name());r.set("fields",json.valueToTree(c.fields()));r.put("scene",c.scene());r.put("status","PENDING");r.put("error","");r.putNull("baseline");r.putNull("hidden");r.put("verdict","PENDING");r.put("note","");}
        if(game!=null){n.put("gameId",game.id());n.set("gameConfiguration",json.valueToTree(game));}
        if(scene!=null){
            n.put("interfaceSource","VISIBILITY_PRIVATE");n.put("interfaceGroupId",scene.groupId());
            n.put("interfaceEnvId",scene.cleanup().environment().envId());n.put("interfaceEnvName",scene.cleanup().environment().envName());
        }
        if(input.stopAt()!=null)n.put("stopAt",input.stopAt().toString());
        if(room!=null){
            ObjectNode actors=n.putObject("sceneRoster");actors.put("selfUid",room.selfUid());actors.set("otherUids",json.valueToTree(room.otherUids()));
            if(room.runawayUid()!=null)actors.put("runawayUid",room.runawayUid());
        }
        persist(n);records.put(id,n);launch(id,()->execute(id,p,input.caseIds(),scene,room));return view(n);
    }
    private void launch(String id,Runnable task){cancelled.set(false);activeId=id;worker=new Thread(()->{try{task.run();}finally{activeId=null;}},"ui-visibility-"+id.substring(0,8));worker.start();}
    private ObjectNode result(ObjectNode run,String id){for(JsonNode n:run.path("results"))if(id.equals(n.path("id").asText()))return (ObjectNode)n;throw new IllegalArgumentException("测试组不存在");}
    private void stage(String id,String s){update(id,n->n.put("stage",s));}
    private void write(String id,String name,Object value){try{Files.writeString(root.resolve(id).resolve(name),value instanceof String s?s:json.writerWithDefaultPrettyPrinter().writeValueAsString(value));}catch(Exception e){throw new IllegalStateException("保存证据失败",e);}}
    private void sendScene(String id,String phase,List<VisibilityScenes.Bound> steps,VisibilityScenes.Prepared plan,Runnable check){
        scenes.send(steps,plan,check,s->stage(id,s),receipt->update(id,n->{
            ObjectNode row=json.valueToTree(receipt);row.put("phase",phase);row.put("time",Instant.now().toString());n.withArray("sceneApiSteps").add(row);
        }));
    }
    private void execute(String id,VisibilityDevice.Profile p,List<String> selection,VisibilityScenes.Prepared scene,VisibilityScenes.RoomPlan room) {
        AtomicBoolean restoring=new AtomicBoolean(),deadlineReached=new AtomicBoolean();
        String stopText=record(id).path("stopAt").asText("");Instant stopAt=stopText.isBlank()?null:Instant.parse(stopText);
        Runnable check=()->{
            if(!restoring.get()){
                if(stopAt!=null&&!Instant.now().isBefore(stopAt)){deadlineReached.set(true);throw new Cancelled();}
                if(cancelled.get())throw new Cancelled();
            }
        };
        var d=new VisibilityDevice(adb,p.deviceSerial(),p,root.resolve(id),check,s->stage(id,s));String terminal="COMPLETED";String message="";boolean dirty=false;String current=null;
        d.fields=VisibilityEvidence.fieldsFor(selection);
        Map<String,Boolean> verifiedSettings=null;
        try {
            Map<String,Boolean> originalSettings=configure(id,d,"original",null);
            update(id,n->n.set("originalSettings",json.valueToTree(originalSettings)));
            stage(id,"读取原始配置日志");BigDecimal originalStart=d.enter();var original=d.waitConfig(originalStart);
            if(!VisibilityEvidence.targetValues(original.value(),d.fields).equals(originalSettings))throw new IllegalStateException("配置页与本轮配置日志不一致，未开始修改");
            verifiedSettings=originalSettings;
            update(id,n->n.set("originalConfig",original.value()));write(id,"original-config.json",original.value());d.list();
            for(var c:VisibilityEvidence.CASES){if(!selection.contains(c.id()))continue;current=c.id();check.run();update(id,n->result(n,c.id()).put("status","COLLECTING"));
                for(boolean hidden:List.of(false,true)){
                    Map<String,Boolean> expected=new LinkedHashMap<>();d.fields.forEach(f->expected.put(f,false));if(hidden)c.fields().forEach(f->expected.put(f,true));
                    stage(id,c.name()+"："+(hidden?"设置隐藏配置":"设置正常显示配置"));
                    // 恢复意图必须在首次点击前持久化；即使取消配置对话框也按需复核恢复。
                    Map<String,Boolean> changes=settingChanges(verifiedSettings,expected);
                    if(!changes.isEmpty()){update(id,n->n.put("restoration","PENDING"));dirty=true;verifiedSettings=null;}
                    String variant=hidden?"hidden":"baseline";String base=c.id()+"-"+variant;
                    configure(id,d,base,changes);
                    stage(id,c.name()+"：进入游戏并核对配置");BigDecimal started=d.enter();var config=d.waitConfig(started);d.hideDebug();
                    if(c.scene().equals("SETTINGS")){d.capture(base+"-lobby.png");}
                    boolean needsRoom=sceneCase(c);
                    if(needsRoom)update(id,n->n.put("sceneCleanup","PENDING"));
                    boolean cleanupAttempted=false;boolean cleanupSucceeded=false;
                    try {
                    if(expansionCase(c)){
                        cleanupAttempted=true;
                        sendScene(id,base+"-reset-room",List.of(scene.cleanup()),scene,check);
                        cleanupAttempted=false;d.pause(2000);
                        sendScene(id,base+"-self-join",List.of(room.selfJoin()),scene,check);
                        stage(id,"等待本机入座及队长状态");d.waitSelfCaptain(started,config.pid(),room.selfUid());d.pause(1800);
                        if(c.scene().equals("KICK")||playingCase(c)){
                            if(room.others()!=null){
                                sendScene(id,base+"-others-join",List.of(room.others()),scene,check);
                                d.waitPlayers(started,config.pid(),room.otherUids());d.pause(1800);
                            }
                            d.waitSelfCaptain(started,config.pid(),room.selfUid());
                        }
                        if(playingCase(c)){
                            var gameEdge=d.clock();sendScene(id,base+"-start",scene.settle(),scene,check);
                            stage(id,"等待进入对局及画面加载");d.waitPlaying(gameEdge,config.pid(),room.selfUid());d.pause(5000);
                            if(c.scene().equals("RUNAWAY")){
                                d.waitPlaying(gameEdge,config.pid(),room.runawayUid());
                                var escapeEdge=d.clock();sendScene(id,base+"-runaway",List.of(room.runaway()),scene,check);
                                stage(id,"等待指定AI逃跑及画面更新");d.waitRunaway(escapeEdge,config.pid(),room.runawayUid());d.pause(3500);
                            }
                            if(c.scene().equals("PLAYING_SETTINGS")){d.capture(base+"-game.png");d.role("gameSettings");d.pause(1200);}
                        }
                    } else if(needsRoom){
                        sendScene(id,base+"-prepare",scene.prepare(),scene,check);
                        if(c.scene().equals("SETTLED")){
                            sendScene(id,base+"-start",scene.settle(),scene,check);
                            stage(id,"开始游戏请求已通过，等待10秒");d.pause(10_000);
                            cleanupAttempted=true;
                            sendScene(id,base+"-cleanup",List.of(scene.cleanup()),scene,check);
                            cleanupSucceeded=true;
                            update(id,n->n.put("sceneCleanup","VERIFIED"));
                            stage(id,"清理响应码已通过，等待5秒截图");d.pause(5_000);
                        } else {
                            d.requirePeerCaptain(started,config.pid(),scene.peer());
                            d.readyAfterPush(config.pid());
                            d.requirePeerCaptain(started,config.pid(),scene.peer());
                        }
                    } else d.scene(c.scene(),config.pid());stage(id,c.name()+"：关闭调试浮层并截图");d.capture(base+".png");
                    String finalLogs=d.logs();var finalConfig=VisibilityEvidence.config(finalLogs,started);if(finalConfig==null)throw new IllegalStateException("截图后本轮配置日志已不可用");
                    List<String> issues=VisibilityEvidence.compare(finalConfig.value(),original.value(),expected);ObjectNode e=json.createObjectNode();
                    // 只由本轮完整配置日志更新已知值，点击成功或旧坐标不能证明配置已生效。
                    verifiedSettings=VisibilityEvidence.targetValues(finalConfig.value(),d.fields);
                    e.put("screenshot",base+".png");e.put("configFile",base+".json");e.put("logFile",base+".log");e.put("capturedAt",Instant.now().toString());e.put("configStatus",issues.isEmpty()?"MATCH":"MISMATCH");e.set("issues",json.valueToTree(issues));e.set("expected",json.valueToTree(expected));e.set("actual",json.valueToTree(VisibilityEvidence.targetValues(finalConfig.value(),d.fields)));e.put("debugHidden",true);e.put("sceneVerified",!Set.of("SETTINGS","PLAYING_SETTINGS").contains(c.scene()));e.put("sceneNote",c.scene().equals("SETTINGS")?"已点击本机标定的设置入口；菜单是否展开及控件显隐由人工核对":"本轮加载及必要加入/准备上报已核对");
                    if(c.scene().equals("SETTINGS"))e.set("extraScreenshots",json.valueToTree(List.of(base+"-lobby.png")));
                    if(c.scene().equals("PLAYING_SETTINGS"))e.set("extraScreenshots",json.valueToTree(List.of(base+"-game.png")));
                    if(expansionCase(c)){e.put("selfUid",room.selfUid());if(room.runawayUid()!=null)e.put("runawayUid",room.runawayUid());}
                    if(needsRoom){write(id,base+"-scene.log",VisibilityEvidence.sceneEvidence(finalLogs,started,config.pid()));e.put("sceneLogFile",base+"-scene.log");}
                    write(id,base+".json",finalConfig.value());write(id,base+".log",finalConfig.evidence());if(needsRoom)e.put("sceneNote",c.scene().equals("SETTLED")?"批量加入并开始游戏后等待10秒，清理响应码通过后等待5秒；以截图人工核对结算画面":"已核对另一名指定真人队长、当前玩家身份及准备上报");
                    if(expansionCase(c))e.put("sceneNote",c.scene().equals("RUNAWAY")?"本机先入座并核队长，开局后指定AI逃跑，等待事件与画面缓冲后截图":"已通过接口依次构造本机队长及所需玩家状态，等待加载后截图；画面由人工核对");
                    if(c.scene().equals("PLAYING_SETTINGS"))e.put("sceneNote","已确认对局状态并点击标定设置入口；菜单展开及菜单内目标控件显隐由截图核对");
                    update(id,n->result(n,c.id()).set(variant,e));
                    } catch(RuntimeException failure){
                        if(needsRoom && cleanupAttempted && !cleanupSucceeded)update(id,n->n.put("sceneCleanup","FAILED"));
                        throw failure;
                    } finally {
                        if(needsRoom && !cleanupAttempted){
                            try{
                                sendScene(id,base+"-cleanup",List.of(scene.cleanup()),scene,()->{});
                                update(id,n->n.put("sceneCleanup","VERIFIED"));
                            }catch(RuntimeException failure){
                                update(id,n->n.put("sceneCleanup","FAILED"));throw failure;
                            }
                        }
                    }
                    d.list();
                }
                stage(id,c.name()+"：恢复原始配置");Map<String,Boolean> restoreChanges=settingChanges(verifiedSettings,originalSettings);
                if(!restoreChanges.isEmpty()){update(id,n->n.put("restoration","PENDING"));dirty=true;}
                verifiedSettings=null;configure(id,d,c.id()+"-restore",restoreChanges);verifyRestored(id,d,original.value());verifiedSettings=originalSettings;dirty=false;update(id,n->{n.put("restoration","RESTORED");result(n,c.id()).put("status","CAPTURED");});
            }
        } catch(Cancelled e){terminal="STOPPED";message=deadlineReached.get()?"到达本轮截止时间，已停止后续采集，保留证据并恢复原配置":"已停止后续采集，保留已采证据";}
          catch(Exception e){terminal="FAILED";message=safe(e);String caseId=current;if(caseId!=null)update(id,n->{result(n,caseId).put("status","FAILED");result(n,caseId).put("error",safe(e));});}
        finally {
            restoring.set(true);
            try {
                if(dirty){stage(id,"收尾：恢复原配置并核对日志");ObjectNode n=record(id);Map<String,Boolean> originalSettings=json.convertValue(n.path("originalSettings"),new com.fasterxml.jackson.core.type.TypeReference<Map<String,Boolean>>(){});configure(id,d,"finally-restore",originalSettings);verifyRestored(id,d,n.path("originalConfig"));update(id,v->v.put("restoration","RESTORED"));}
                d.finish();
            }catch(Exception e){terminal=dirty?"RESTORE_FAILED":"FAILED";message=(message.isBlank()?"":message+"；")+"收尾未完成："+safe(e);if(dirty)update(id,n->n.put("restoration","FAILED"));}
            String status=terminal,notice=message;update(id,n->{n.put("status",status);n.put("notice",notice);n.put("stage",status.equals("COMPLETED")?"证据采集完成，等待人工验收":"任务已停止，请查看记录");n.put("endedAt",Instant.now().toString());});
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
    private void verifyRestored(String id,VisibilityDevice d,JsonNode original){BigDecimal time=d.enter();var actual=d.waitConfig(time);write(id,"restored-config.json",actual.value());if(!original.equals(actual.value()))throw new IllegalStateException("恢复后配置与原始日志不一致");d.list();}
    public synchronized JsonNode stop(String id){record(id);if(id.equals(activeId)&&Set.of("RUNNING","STOPPING").contains(record(id).path("status").asText())){cancelled.set(true);update(id,n->{n.put("status","STOPPING");n.put("stage","正在停止；等待当前操作结束并恢复原配置");});}return get(id);}
    public synchronized JsonNode restore(String id){idle();ObjectNode n=record(id);if(!Set.of("PENDING","FAILED").contains(n.path("restoration").asText()))throw new IllegalArgumentException("该记录没有待恢复配置");if(!n.path("originalSettings").isObject()||!n.path("originalConfig").isObject())throw new IllegalStateException("没有完整原配置，不能自动恢复");List<String> selection=new ArrayList<>();n.path("selectedCases").forEach(c->selection.add(c.asText()));
        var fields=VisibilityEvidence.fieldsFor(selection);var expectedOriginal=VisibilityEvidence.targetValues(n.path("originalConfig"),fields);if(n.path("originalSettings").size()!=expectedOriginal.size())throw new IllegalStateException("原始设置不完整，不能自动恢复");for(var value:expectedOriginal.entrySet()){JsonNode recorded=n.path("originalSettings").path(value.getKey());if(!recorded.isBoolean()||recorded.booleanValue()!=value.getValue())throw new IllegalStateException("原始设置与原配置日志矛盾，未操作设备");}var p=json.convertValue(n.path("profile"),VisibilityDevice.Profile.class);validate(p);update(id,v->{v.put("status","RUNNING");v.put("stage","显式恢复原配置");});launch(id,()->{try{var d=new VisibilityDevice(adb,p.deviceSerial(),p,root.resolve(id),()->{},s->stage(id,s));d.fields=fields;var desired=json.convertValue(record(id).path("originalSettings"),new com.fasterxml.jackson.core.type.TypeReference<Map<String,Boolean>>(){});configure(id,d,"explicit-restore",desired);verifyRestored(id,d,record(id).path("originalConfig"));d.finish();update(id,v->{v.put("status","STOPPED");v.put("restoration","RESTORED");v.put("stage","原配置已恢复，未自动续测");v.put("notice","");});}catch(Exception e){update(id,v->{v.put("status","RESTORE_FAILED");v.put("restoration","FAILED");v.put("notice",safe(e));});}});return get(id);}
    public synchronized JsonNode review(String id,Review review){if(hasExecutionOwner())throw new IllegalStateException("采集中请等待再保存人工结论");ObjectNode n=record(id);if(review==null||review.expectedRevision!=n.path("revision").asLong())throw new IllegalStateException("记录已更新，请刷新后再保存");if(!Set.of("PASS","FAIL","UNKNOWN","PENDING").contains(review.verdict)||review.note!=null&&review.note.length()>4000)throw new IllegalArgumentException("人工结论或备注无效");ObjectNode r=result(n,review.caseId);if("PASS".equals(review.verdict)){for(String variant:List.of("baseline","hidden")){JsonNode e=r.path(variant);if(!e.isObject()||e.path("screenshot").asText().isBlank())throw new IllegalArgumentException("缺少两轮截图，不能判通过");try{if(javax.imageio.ImageIO.read(file(id,e.path("screenshot").asText()).toFile())==null)throw new IllegalArgumentException("截图不可读");}catch(java.io.IOException ex){throw new IllegalArgumentException("截图不可读，不能判通过");}}}update(id,v->{ObjectNode target=result(v,review.caseId);target.put("verdict",review.verdict);target.put("note",Objects.toString(review.note,""));});return get(id);}
    public synchronized Path file(String id,String file){record(id);if(!file.matches("(?:(?:join|ready|start|setting|help|cancelReady|settlement|settleClose|settleAgain|lobbyInfo|captain|kick|lobbyRule|gameSetting|gameHelp|background|logo|runaway)-(?:baseline|hidden)(?:-(?:lobby|game|scene))?\\.(?:png|json|log)|(?:original|restored)-config\\.json)"))throw new IllegalArgumentException("不允许读取该文件");Path p=root.resolve(id).resolve(file);if(Files.isSymbolicLink(root)||Files.isSymbolicLink(root.resolve(id))||!Files.isRegularFile(p,LinkOption.NOFOLLOW_LINKS))throw new IllegalArgumentException("证据文件不存在");return p;}
    private static String safe(Exception e){return Objects.toString(e.getMessage(),e.getClass().getSimpleName());}
    private static final class Cancelled extends RuntimeException {}
    @PreDestroy public void shutdown(){closing=true;cancelled.set(true);Thread t=worker;if(t!=null&&t.isAlive())try{t.join(120000);}catch(InterruptedException e){Thread.currentThread().interrupt();}}
}
