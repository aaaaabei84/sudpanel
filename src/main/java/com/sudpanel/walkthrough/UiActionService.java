package com.sudpanel.walkthrough;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.config.AppProperties;
import com.sudpanel.locator.UiStateReader;
import com.sudpanel.locator.UiStateReader.Selector;
import com.sudpanel.locator.UiStateReader.UiState;
import com.sudpanel.perf.PerfDeviceLayout;
import java.io.IOException;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.*;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.http.HttpStatus;

@Service
public class UiActionService {
    public record Target(Selector selector,Integer index) {}
    public record Coordinate(String serial,String window,PerfDeviceLayout layout,int x,int y) {}
    public record Expect(Target target,String attribute,String value) {}
    public record Action(UUID id,String device,String pkg,Target target,Coordinate fallback,Expect expect,ActionTiming.Rule logRule) {}
    public record Page(String pkg,String window,PerfDeviceLayout layout,List<UiState> controls) {}
    record Process(int pid,long startTicks) {}
    private final AdbClient adb;
    private final ObjectMapper json;
    private final UiStateReader reader;
    private final WalkthroughLogWindow logs;
    private final MaintenanceActivity activity;
    private final Path root;
    private final AtomicBoolean owner=new AtomicBoolean();
    private static final Pattern FOCUS=Pattern.compile("mCurrentFocus=Window\\{[^\\n}]*?\\s([\\w.$]+/[\\w.$]+)(?=[\\s}])");
    private static final Set<String> ATTRS=Set.of("exists","absent","checked","selected","enabled","text","bounds");

    public UiActionService(AdbClient adb,ObjectMapper json,UiStateReader reader,AppProperties props,MaintenanceActivity activity) {
        this.adb=adb;this.json=json;this.reader=reader;this.activity=activity;
        root=Path.of(props.dbPath()).toAbsolutePath().getParent().resolve("screenshots/ui-actions");
        logs=new WalkthroughLogWindow(adb,json);
    }
    public boolean busy(){return owner.get();}
    private String focus(String device) {
        if(device==null || device.isBlank() || device.length()>256 || !"device".equals(adb.getState(device)))
            throw new IllegalArgumentException("请选择已授权的在线设备");
        var r=adb.shell(device,"dumpsys window | grep mCurrentFocus=",4);
        var m=FOCUS.matcher(r.out());
        if(!r.ok() || !m.find())throw new IllegalArgumentException("当前前台窗口无法识别，请先打开目标应用");
        return m.group(1);
    }
    private List<UiState> controls(String xml,String pkg){
        List<UiState> nodes=reader.page(xml,pkg);
        if(nodes.isEmpty())throw new IllegalArgumentException("控件树没有目标应用节点，请核对当前窗口");
        return nodes;
    }
    private void idle() {if(activity.busy())throw new IllegalStateException("设备已被测试任务占用，请等任务结束");}
    public Page inspect(String device){
        idle();String window=focus(device), pkg=window.split("/",2)[0];
        String xml=adb.freshUiDump(device,UUID.randomUUID());
        if(!window.equals(focus(device)))throw new IllegalStateException("读取期间窗口已切换");
        return new Page(pkg,window,PerfDeviceLayout.read(adb,device),controls(xml,pkg).stream()
                .filter(n->n.resourceId()!=null || n.text()!=null || Boolean.TRUE.equals(n.clickable())).limit(500).toList());
    }

    static UiState locate(List<UiState> nodes,Target target) {
        List<UiState> matches=nodes.stream().filter(n->UiStateReader.matches(n,target.selector())).toList();
        if(target.index()!=null){int index=target.index();return index>=1 && index<=matches.size()?matches.get(index-1):null;}
        if(matches.size()>1)throw new IllegalArgumentException("命中多个控件，请补充文本或明确指定序号");
        return matches.isEmpty()?null:matches.getFirst();
    }
    private static String attr(UiState n,String name){
        if("exists".equals(name)||"absent".equals(name))return Boolean.toString(n!=null);
        if(n==null)return null;
        Object value=switch(name){
            case "checked"->n.checked(); case "selected"->n.selected(); case "enabled"->n.enabled();
            case "text"->n.text();case "bounds"->n.bounds()==null?null:Arrays.toString(n.bounds()).replace(" ","");
            default->null;};
        return value==null?null:value.toString();
    }
    static String verdict(Expect e,UiState before,UiState after) {
        String a=e.attribute();
        if(a.equals("absent"))return after==null?"PASS":"MISMATCH";
        if(after==null)return "NOT_FOUND";
        if(a.equals("exists"))return "PASS";
        String value=attr(after,a), initial=attr(before,a);
        if(value==null || "toggle".equals(e.value()) && initial==null)return "UNKNOWN";
        boolean ok="toggle".equals(e.value()) && Set.of("selected","checked","enabled").contains(a)
                ?!value.equals(initial):value.equals(e.value());
        return ok?"PASS":"MISMATCH";
    }
    private static void validate(Target t){
        if(t==null || t.selector()==null || t.index()!=null && (t.index()<1 || t.index()>500))
            throw new IllegalArgumentException("请选择有效控件与序号");
        var s=t.selector();
        if(java.util.stream.Stream.of(s.resourceId(),s.text(),s.className()).allMatch(v->v==null||v.isBlank()))
            throw new IllegalArgumentException("控件条件不能为空");
    }
    private void validate(Action a){
        if(a==null||a.id()==null||a.pkg()==null||!a.pkg().matches("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+"))
            throw new IllegalArgumentException("请先读取并确认目标应用");
        validate(a.target());
        if(a.expect()==null && a.logRule()==null || a.expect()!=null && !ATTRS.contains(Objects.toString(a.expect().attribute(),"")))
            throw new IllegalArgumentException("请选择要核对的控件属性");
        if(a.expect()!=null){
            validate(a.expect().target());
            if(Set.of("checked","selected","enabled").contains(a.expect().attribute())
                    && !Set.of("true","false","toggle").contains(Objects.toString(a.expect().value(),"")))
                throw new IllegalArgumentException("勾选、选中或可用状态请选择是、否或与操作前相反");
        }
        if(a.logRule()!=null)a.logRule().validate();
    }
    private Process process(String device,String pkg){
        var r=adb.shell(device,"set -- $(pidof "+pkg+"); test $# -eq 1 && cat /proc/$1/stat",4);
        if(!r.ok())throw new IllegalStateException("目标应用进程缺失或不唯一");
        String stat=r.out().trim();return new Process(Integer.parseInt(stat.split(" ",2)[0]),
                Long.parseLong(stat.substring(stat.lastIndexOf(')')+2).split("\\s+")[19]));
    }
    private static int[] coordinates(Coordinate c,UiState selected,Action a,String window,PerfDeviceLayout actual) {
        if(selected!=null){
            int[] b=selected.bounds();
            if(b==null || b[0]<0 || b[1]<0 || b[2]<=b[0] || b[3]<=b[1] || Boolean.FALSE.equals(selected.enabled()))
                throw new IllegalStateException("控件不可点或边界无效");
            int[] center=selected.center();
            if(actual!=null && actual.known()){
                int width=actual.rotation()%2==0?actual.width():actual.height();
                int height=actual.rotation()%2==0?actual.height():actual.width();
                if(center[0]>=width || center[1]>=height)throw new IllegalStateException("控件中心已超出可见屏幕");
            }
            return center;
        }
        if(c==null)throw new IllegalStateException("未定位到点击目标");
        if(!a.device().equals(c.serial()) || !window.equals(c.window()) || !actual.matches(c.layout()))
            throw new IllegalStateException("标定设备、布局或窗口不匹配");
        int width=actual.rotation()%2==0?actual.width():actual.height();
        int height=actual.rotation()%2==0?actual.height():actual.width();
        if(c.x()<0 || c.y()<0 || c.x()>=width || c.y()>=height)throw new IllegalStateException("兜底坐标越界");
        return new int[]{c.x(),c.y()};
    }
    private String signature(Action a) throws IOException {
        try{return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(json.writeValueAsBytes(a)));}
        catch(java.security.NoSuchAlgorithmException impossible){throw new IllegalStateException(impossible);}
    }
    private ObjectNode replay(Action a) throws IOException {
        var saved=get(a.id());
        if(!signature(a).equals(saved.path("requestHash").asText()))throw new ResponseStatusException(HttpStatus.CONFLICT,"相同操作标识绑定了不同规则");
        return saved;
    }
    public ObjectNode execute(Action a) throws IOException {
        validate(a);Path dir=evidenceDirectory(a.id()), result=dir.resolve("result.json");
        if(Files.isRegularFile(result))return replay(a);
        idle();
        if(!owner.compareAndSet(false,true))throw new ResponseStatusException(HttpStatus.CONFLICT,"已有操作在执行");
        try {
            Files.createDirectories(root);
            try{Files.createDirectory(dir);}catch(FileAlreadyExistsException repeat){return replay(a);}
            ObjectNode out=json.createObjectNode().put("id",a.id().toString()).put("status","RUNNING")
                    .put("startedMs",System.currentTimeMillis()).put("tapAttempted",false).put("requestHash",signature(a));
            out.set("target",json.valueToTree(a.target()));out.set("expect",json.valueToTree(a.expect()));
            out.set("logRule",json.valueToTree(a.logRule()));save(result,out);
            try {
                String window=focus(a.device());
                if(!window.startsWith(a.pkg()+"/"))throw new IllegalStateException("当前前台应用与所选应用不同");
                if(!adb.screencap(a.device(),dir.resolve("before.png").toString()))throw new IllegalStateException("点击前截图失败");
                String xml=adb.freshUiDump(a.device(),a.id());Files.writeString(dir.resolve("before.xml"),xml);
                List<UiState> nodes=controls(xml,a.pkg());
                UiState selected=locate(nodes,a.target()),before=a.expect()==null?null:locate(nodes,a.expect().target());
                int[] xy=coordinates(a.fallback(),selected,a,window,PerfDeviceLayout.read(adb,a.device()));
                out.put("source",selected==null?"匹配布局坐标":"控件树");out.set("before",json.valueToTree(before));
                var rule=a.logRule();
                WalkthroughLogWindow.Snapshot start=null;Process target=null;
                if(rule!=null){
                    target=process(a.device(),a.pkg());start=logs.read(a.device(),target.pid());
                    if(start.warning()!=null)throw new IllegalStateException(start.warning());
                    waitMs(rule.beforeMs());
                }
                if(!window.equals(focus(a.device())))throw new IllegalStateException("点击前窗口已变化");
                // 等待前窗可能发生布局变化，重新定位，绝不复用之前的点。
                if(rule!=null && rule.beforeMs()>0){
                    List<UiState> fresh=controls(adb.freshUiDump(a.device(),a.id()),a.pkg());
                    selected=locate(fresh,a.target());before=a.expect()==null?null:locate(fresh,a.expect().target());
                    xy=coordinates(a.fallback(),selected,a,window,PerfDeviceLayout.read(adb,a.device()));
                    out.set("before",json.valueToTree(before));out.put("source",selected==null?"匹配布局坐标":"控件树");
                }
                if(!window.equals(focus(a.device())))throw new IllegalStateException("执行前窗口已切换");
                out.put("tapAttempted",true);save(result,out);
                long sent=System.nanoTime();
                WalkthroughLogWindow.Clock mark=null;
                if(rule==null)adb.tap(a.device(),xy[0],xy[1]);
                else mark=logs.markAndTap(a.device(),xy[0],xy[1]);
                waitMs(250);
                String ui="SKIPPED";
                if(a.expect()!=null){
                    try{
                        String afterXml=adb.freshUiDump(a.device(),a.id());Files.writeString(dir.resolve("after.xml"),afterXml);
                        if(!focus(a.device()).startsWith(a.pkg()+"/"))throw new IllegalStateException("点击后目标应用已离开前台");
                        UiState after=locate(controls(afterXml,a.pkg()),a.expect().target());
                        out.set("after",json.valueToTree(after));ui=verdict(a.expect(),before,after);
                    }catch(RuntimeException badTree){ui="UNKNOWN";out.put("message",badTree.getMessage());}
                    if(!"PASS".equals(ui) && focus(a.device()).startsWith(a.pkg()+"/"))adb.screencap(a.device(),dir.resolve("after.png").toString());
                }
                out.put("uiStatus",ui);
                String timing="PASS";
                if(rule!=null){
                    waitMs(Math.max(0,rule.windowMs()+rule.lateMs()-(System.nanoTime()-sent)/1_000_000L+1));
                    var end=logs.read(a.device(),target.pid());var delta=logs.difference(logs.boundary(start),end);
                    boolean reliable=delta.warning()==null && WalkthroughLogWindow.continuous(start.clock(),mark)
                            && WalkthroughLogWindow.continuous(mark,end.clock()) && target.equals(process(a.device(),a.pkg()))
                            && end.clock().epochMicros()-mark.epochMicros()>=1000L*(rule.windowMs()+rule.lateMs());
                    var finding=reliable?ActionTiming.judge(rule,delta.text(),mark.epochMicros(),target.pid()):
                            ActionTiming.unknown(Objects.toString(delta.warning(),"日志时钟、观察时长或进程边界不完整"));
                    out.set("timing",json.valueToTree(finding));out.put("actionEpochUs",mark.epochMicros());timing=finding.state();
                }
                out.put("status",Set.of("PASS","SKIPPED").contains(ui)&&"PASS".equals(timing)?"PASS":"UNKNOWN".equals(ui)||"UNKNOWN".equals(timing)?"UNKNOWN":"FAIL");
            } catch(RuntimeException failure){
                String why=Objects.toString(failure.getMessage(),"证据不完整");
                out.put("status","UNKNOWN");out.put("message",why);
                if(why.contains("未定位到点击目标"))out.put("uiStatus","LOCATOR_NOT_FOUND");
                if(why.contains("多个控件"))out.put("uiStatus","AMBIGUOUS");
            } finally {
                try{
                    if(!"PASS".equals(out.path("status").asText()) && focus(a.device()).startsWith(a.pkg()+"/")){
                        if(!Files.exists(dir.resolve("after.png")))adb.screencap(a.device(),dir.resolve("after.png").toString());
                        if(!Files.exists(dir.resolve("after.xml")))Files.writeString(dir.resolve("after.xml"),adb.freshUiDump(a.device(),a.id()));
                    }
                }catch(Exception unavailable){out.put("evidenceWarning","收尾时界面证据不完整");}
                if("PASS".equals(out.path("status").asText()))for(String file:List.of("before.png","before.xml","after.xml"))Files.deleteIfExists(dir.resolve(file));
                var files=out.putArray("files");
                for(String name:List.of("before.png","after.png","before.xml","after.xml"))if(Files.isRegularFile(dir.resolve(name)))files.add(name);
                out.put("endedMs",System.currentTimeMillis());save(result,out);
            }
            return out;
        } finally {owner.set(false);}
    }
    private static void waitMs(long millis){try{Thread.sleep(millis);}catch(InterruptedException e){Thread.currentThread().interrupt();throw new IllegalStateException("操作已中断");}}
    private void save(Path file,ObjectNode node)throws IOException {
        Path tmp=file.resolveSibling("result.tmp");json.writeValue(tmp.toFile(),node);
        Files.move(tmp,file,StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);
    }
    private Path evidenceDirectory(UUID id){
        Path dir=root.resolve(id.toString());
        if(Files.isSymbolicLink(root.getParent()) || Files.isSymbolicLink(root) || Files.isSymbolicLink(dir))
            throw new ResponseStatusException(HttpStatus.CONFLICT,"证据目录含符号链接");
        return dir;
    }
    public ObjectNode get(UUID id)throws IOException{
        Path f=evidenceDirectory(id).resolve("result.json");
        if(!Files.isRegularFile(f,LinkOption.NOFOLLOW_LINKS))throw new ResponseStatusException(HttpStatus.NOT_FOUND,"没有此操作记录");
        ObjectNode out=(ObjectNode)json.readTree(f.toFile());
        if(!busy() && "RUNNING".equals(out.path("status").asText()))out.put("status","UNKNOWN").put("message","原操作中断，须核对现场后再发起新动作");
        return out;
    }
    public Path file(UUID id,String filename){
        if(!Set.of("before.png","after.png","before.xml","after.xml").contains(filename))throw new IllegalArgumentException("文件名无效");
        Path p=evidenceDirectory(id).resolve(filename);
        if(!Files.isRegularFile(p,LinkOption.NOFOLLOW_LINKS))throw new ResponseStatusException(HttpStatus.NOT_FOUND,"未保留该证据");
        return p;
    }
}
