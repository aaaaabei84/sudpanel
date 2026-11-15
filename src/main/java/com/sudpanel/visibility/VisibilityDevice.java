package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.*;
import com.sudpanel.adb.AdbClient;
import java.awt.image.BufferedImage;
import java.io.*;
import java.math.BigDecimal;
import java.nio.file.*;
import java.util.*;
import java.util.function.*;
import java.util.regex.*;
import javax.imageio.ImageIO;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.*;
import org.xml.sax.InputSource;

/** 原生配置页按标题/字段/已选状态定位，游戏绘制区域使用本机显式标定坐标。 */
final class VisibilityDevice {
    record Point(int x,int y) {}
    record NativeControls(String gameContainer, String exitButton) {
        boolean matches(Element node, String pkg, String name) {
            return name != null && !name.isBlank()
                    && (pkg + ":id/" + name).equals(node.getAttribute("resource-id"));
        }
    }
    record Profile(String gameName,String entryText,String packageName,String deviceSerial,int width,int height,
                   Map<String,Point> points,int debugRgb,int debugTolerance,com.sudpanel.perf.PerfDeviceLayout calibrationLayout,
                   NativeControls nativeControls) {
        public Profile(String gameName,String entryText,String packageName,String deviceSerial,int width,int height,
                       Map<String,Point> points,int debugRgb,int debugTolerance,com.sudpanel.perf.PerfDeviceLayout layout) {
            this(gameName,entryText,packageName,deviceSerial,width,height,points,debugRgb,debugTolerance,layout,null);
        }
        public Profile(String gameName,String entryText,String packageName,String deviceSerial,int width,int height,Map<String,Point> points,int debugRgb,int debugTolerance){
            this(gameName,entryText,packageName,deviceSerial,width,height,points,debugRgb,debugTolerance,null);
        }
    }
    private final AdbClient adb;final String serial;final Profile profile;private final Path dir;
    private final Runnable check;private final Consumer<String> progress;
    private String location="LIST";
    private BigDecimal lastWall,lastUptime;private String boot;
    private BigDecimal entryStart;
    private String process;
    private final String remote="/sdcard/sudpanel-visibility.xml";
    private static final int CONFIG_PAGE_LIMIT=65;
    // 只记本 driver 已实测的标题布局和滚动步数；不跨操作保存 XML 或点击坐标。
    private String configOrigin;
    private final Map<Integer,String> configPages=new HashMap<>();
    private final Map<String,Integer> configFieldPages=new HashMap<>();
    List<String> fields=VisibilityEvidence.FIELDS;
    private long commandCount,dumpCount,swipeCount;
    VisibilityDevice(AdbClient adb,String serial,Profile profile,Path dir,Runnable check,Consumer<String> progress) {
        this.adb=adb;this.serial=serial;this.profile=profile;this.dir=dir;this.check=check;this.progress=progress;
    }
    Map<String,Long> metrics(){return Map.of("commands",commandCount,"dumps",dumpCount,"swipes",swipeCount);}
    String raw(String...args) {
        check.run();commandCount++;var r=adb.raw(Arrays.asList(args));
        if(r==null||!r.ok()){
            String action=Arrays.stream(args).anyMatch(a->a.contains("uiautomator dump"))?"读取控件树":Arrays.asList(args).contains("logcat")?"读取日志":"设备操作";
            String detail=r==null?"无返回":Objects.toString(r.err(),"").strip();
            if(detail.isEmpty()&&r!=null)detail="退出码 "+r.exitCode();
            throw new IllegalStateException("设备命令失败（"+action+"），未采用部分输出："+detail.substring(0,Math.min(500,detail.length())));
        }
        return r.out();
    }
    void pause(long millis){try{Thread.sleep(millis);}catch(InterruptedException e){Thread.currentThread().interrupt();throw new IllegalStateException("操作已中断");}check.run();}
    BigDecimal clock(){String[] parts=raw("-s",serial,"shell","date +%s.%N && cat /proc/uptime && cat /proc/sys/kernel/random/boot_id").strip().split("\\R");
        if(parts.length!=3||!parts[0].matches("\\d+\\.\\d{1,9}")||!parts[1].matches("\\d+\\.\\d+\\s+\\d+\\.\\d+"))throw new IllegalStateException("设备时钟不可读");
        BigDecimal wall=new BigDecimal(parts[0]),up=new BigDecimal(parts[1].split("\\s+")[0]);String currentBoot=parts[2];
        if(lastWall!=null&&(!Objects.equals(boot,currentBoot)||wall.compareTo(lastWall)<0||up.compareTo(lastUptime)<0||wall.subtract(lastWall).subtract(up.subtract(lastUptime)).abs().compareTo(new BigDecimal("0.5"))>0))throw new IllegalStateException("设备重启或时钟跳变，本轮证据时间不可确认");
        lastWall=wall;lastUptime=up;boot=currentBoot;return wall;}
    String logs(){clock();String pid=raw("-s",serial,"shell","pidof",profile.packageName).strip();if(!pid.matches("[1-9]\\d*"))throw new IllegalStateException("目标应用进程缺失或不唯一");if(process!=null&&!process.equals(pid))throw new IllegalStateException("应用进程已重启，停止沿用当前日志证据");process=pid;
        String s=raw("-s",serial,"logcat","-d","--pid",pid,"-v","epoch","-v","usec");BigDecimal end=clock();if(s.length()>8*1024*1024)throw new IllegalStateException("目标应用日志超限，不能证明完整配置");for(var line:VisibilityEvidence.lines(s,BigDecimal.ZERO))if(line.time().compareTo(end)>0)throw new IllegalStateException("日志含晚于设备读取时刻的记录，时间范围不可确认");return s;}
    BufferedImage screen(Path path) {
        check.run();commandCount++;if(!adb.screencap(serial,path.toString()))throw new IllegalStateException("截图失败");
        try{BufferedImage im=ImageIO.read(path.toFile());if(im==null||im.getWidth()!=profile.width||im.getHeight()!=profile.height)throw new IllegalStateException("设备尺寸或方向与本机标定不一致，已停止点击");return im;}catch(IOException e){throw new IllegalStateException("截图不可读",e);}
    }
    void foreground(){String window=raw("-s",serial,"shell","dumpsys","window");boolean focused=window.lines().anyMatch(l->l.contains("mCurrentFocus=")&&l.contains(profile.packageName+"/"));if(!focused)throw new IllegalStateException("应用不在前台或有系统窗口覆盖，已停止坐标点击");}
    void role(String name){role(name,null);}
    void role(String name,String next){check.run();foreground();
        if(profile.calibrationLayout()!=null&&!profile.calibrationLayout().matches(com.sudpanel.perf.PerfDeviceLayout.read(adb,serial)))
            throw new IllegalStateException("设备方向或尺寸与设置标定不一致，请重新标定");
        screen(dir.resolve("layout-check.png"));Point p=profile.points.get(name);if(p==null||p.x<0||p.y<0||p.x>=profile.width||p.y>=profile.height)throw new IllegalStateException("缺少已标定操作："+name);if(next!=null)location="UNKNOWN";commandCount++;adb.tap(serial,p.x,p.y);if(next!=null)location=next;pause(220);}
    Document dump() {
        dumpCount++;
        // && 同时约束删除、导出与读取；导出失败或没有新文件时绝不读取上一次 XML。
        String xml=raw("-s",serial,"shell","rm -f "+remote+" && uiautomator dump "+remote+
                " >/dev/null && test -s "+remote+" && cat "+remote);
        try {
            DocumentBuilderFactory f=DocumentBuilderFactory.newInstance();f.setFeature("http://apache.org/xml/features/disallow-doctype-decl",true);
            f.setFeature("http://xml.org/sax/features/external-general-entities",false);f.setFeature("http://xml.org/sax/features/external-parameter-entities",false);
            var d=f.newDocumentBuilder().parse(new InputSource(new StringReader(xml)));
            boolean matched=false;for(Element n:nodes(d))if(profile.packageName.equals(n.getAttribute("package")))matched=true;
            if(!matched)throw new IllegalStateException("当前页面不是已标定应用");return d;
        }catch(Exception e){throw new IllegalStateException("无法取得当前配置页控件树，未猜测点击",e);}
    }
    static List<Element> nodes(Node node){NodeList ns=node instanceof Document d?d.getElementsByTagName("node"):((Element)node).getElementsByTagName("node");List<Element> out=new ArrayList<>();for(int i=0;i<ns.getLength();i++)out.add((Element)ns.item(i));return out;}
    static Element exact(Document d,String text){List<Element> matches=nodes(d).stream().filter(e->text.equals(e.getAttribute("text"))).toList();if(matches.size()>1)throw new IllegalStateException("页面存在多个同名控件："+text);return matches.isEmpty()?null:matches.getFirst();}
    static int[] bounds(Element e){Matcher m=Pattern.compile("\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]").matcher(e.getAttribute("bounds"));if(!m.matches())throw new IllegalStateException("控件范围不可读");return new int[]{Integer.parseInt(m.group(1)),Integer.parseInt(m.group(2)),Integer.parseInt(m.group(3)),Integer.parseInt(m.group(4))};}
    void tap(Element e){int[] b=bounds(e);if(b[2]<=b[0]||b[3]<=b[1])throw new IllegalStateException("控件未完整显示");check.run();commandCount++;adb.tap(serial,(b[0]+b[2])/2,(b[1]+b[3])/2);pause(160);}
    void scroll(boolean down){check.run();int x=profile.width*4/5;
        int y=location.equals("CONFIG") && down?profile.height*4/5:profile.height*3/5;
        int to=down?profile.height*2/5:profile.height*4/5;
        swipeCount++;raw("-s",serial,"shell","input","swipe",String.valueOf(x),String.valueOf(y),String.valueOf(x),String.valueOf(to),"650");pause(120);}
    void list() {listPage();}
    private Document listPage() {
        // 已由本driver进入游戏时直接使用显式标定的宿主退出位置。
        // 活跃游戏的持续渲染可能让uiautomator等不到idle，退出前不能依赖dump。
        if(location.equals("GAME")){role("exit","UNKNOWN");return waitList();}
        Document d=dump();
        if(exact(d,"游戏配置")!=null){location="LIST";return d;}
        Element exit=nativeExit(d,profile.packageName,profile.nativeControls);
        if(exit!=null){
            int[] b=bounds(exit);
            if(b[2]<=b[0]||b[3]<=b[1]||b[2]>profile.width||b[3]>profile.height)throw new IllegalStateException("宿主退出控件不在可见屏幕，未点击");
            foreground();screen(dir.resolve("layout-check.png"));navigate(exit,"UNKNOWN");
        }
        else if(location.equals("CONFIG")){Element cancel=exact(d,"Cancle");if(cancel==null)cancel=exact(d,"Cancel");if(cancel==null)throw new IllegalStateException("找不到配置页取消按钮");navigate(cancel,"UNKNOWN");}
        else throw new IllegalStateException("未识别到游戏列表或宿主退出控件，请返回游戏列表后重试");
        return waitList();
    }
    private Document waitList(){
        // 点击成功不代表页面已切换。仅观察，不在过渡期间重复点旧坐标。
        for(int attempt=0;attempt<4;attempt++){
            Document d=dump();if(exact(d,"游戏配置")!=null){location="LIST";return d;}
            if(attempt<3)pause(300);
        }
        throw new IllegalStateException("退出后仍未出现游戏列表，已停止后续点击");
    }
    static Element nativeExit(Document page,String pkg,NativeControls controls){
        if (controls == null) return null;
        boolean game=nodes(page).stream().anyMatch(n->pkg.equals(n.getAttribute("package"))&&
                controls.matches(n, pkg, controls.gameContainer()));
        if(!game)return null;
        var exits=nodes(page).stream().filter(n->pkg.equals(n.getAttribute("package"))&&
                controls.matches(n, pkg, controls.exitButton())&&
                "true".equals(n.getAttribute("clickable"))&&"true".equals(n.getAttribute("enabled"))).toList();
        if(exits.size()>1)throw new IllegalStateException("宿主退出控件不唯一，未点击");
        return exits.isEmpty()?null:exits.getFirst();
    }
    void navigate(Element e,String next){int[] b=bounds(e);check.run();location="UNKNOWN";commandCount++;adb.tap(serial,(b[0]+b[2])/2,(b[1]+b[3])/2);location=next;pause(220);}
    Document configPage() {Document d=listPage();navigate(Objects.requireNonNull(exact(d,"游戏配置")),"CONFIG");d=dump();if(exact(d,"OK")==null)throw new IllegalStateException("未打开配置页");return d;}
    /** 标题下一行的 hide 单选按钮，必须有标题与字段同时在树里，绝不复用旧屏幕坐标。 */
    static Map<String,Element> radios(Document d,String field) {
        Element title=exact(d,field);if(title==null)return Map.of();
        Node header=title.getParentNode(),row=header.getNextSibling();
        for(int i=0;row!=null&&i<3;i++,row=row.getNextSibling()) {
            if(!(row instanceof Element element))continue;
            var ns=nodes(element);boolean hide=ns.stream().anyMatch(e->"hide".equals(e.getAttribute("text")));
            if(!hide)continue;
            Map<String,Element> result=new HashMap<>();
            for(Element n:ns)if("android.widget.RadioButton".equals(n.getAttribute("class")))result.put(n.getAttribute("text"),n);
            if(result.containsKey("true")&&result.containsKey("false"))return result;
        }
        return Map.of();
    }
    private static String layout(Document d) {
        StringBuilder signature=new StringBuilder();
        for(Element n:nodes(d)){
            String text=n.getAttribute("text");
            if(!text.isBlank() && !Set.of("true","false","hide","custom","OK","Cancel","Cancle").contains(text))
                signature.append(n.getAttribute("class")).append(':').append(text).append('\n');
        }
        return signature.toString();
    }
    private boolean completeRadios(Map<String,Element> radio) {
        if(radio.isEmpty())return false;
        for(Element e:radio.values()) {
            int[] b=bounds(e);
            if(b[0]<0||b[2]>profile.width||b[2]<=b[0]||b[3]<=b[1]
                    ||b[1]<profile.height*.055||b[3]>profile.height*.92)return false;
        }
        return true;
    }
    private static boolean selected(Map<String,Element> radio,String field) {
        String yes=radio.get("true").getAttribute("checked"),no=radio.get("false").getAttribute("checked");
        if(!Set.of("true","false").contains(yes)||!Set.of("true","false").contains(no)||yes.equals(no))
            throw new IllegalStateException("无法判断 "+field+" 当前显隐状态");
        return "true".equals(yes);
    }
    private void resetConfigPath(Document d) {
        configOrigin=layout(d);configPages.clear();configFieldPages.clear();configPages.put(0,configOrigin);
    }
    private void cancelConfig(Document d) {
        Element cancel=exact(d,"Cancle");if(cancel==null)cancel=exact(d,"Cancel");
        if(cancel==null)throw new IllegalStateException("找不到配置页取消按钮");navigate(cancel,"LIST");
    }
    Map<String,Boolean> settings(Map<String,Boolean> desired,Consumer<Map<String,Boolean>> beforeChange) {
        if(desired!=null) {
            for(var entry:desired.entrySet())if(!fields.contains(entry.getKey())||entry.getValue()==null)
                throw new IllegalArgumentException("未知或无效的显隐配置项："+entry.getKey());
            if(desired.isEmpty())return Map.of();
        }
        List<String> fields=this.fields.stream().filter(f->desired==null||desired.containsKey(f)).toList();
        Document d=configPage();
        if(!layout(d).equals(configOrigin))resetConfigPath(d);
        int firstPage=fields.stream().allMatch(configFieldPages::containsKey)
                ?Math.max(0,fields.stream().mapToInt(configFieldPages::get).min().orElse(0)-1):0;
        if(firstPage>0) {
            // 仅跳过已读过的前段，每个小步仍可取消；停在目标前一页，避免跨过边缘控件。
            for(int page=0;page<firstPage;page++)scroll(true);
            d=dump();
            if(!layout(d).equals(configPages.get(firstPage))) {
                Document landed=d;
                boolean found=fields.stream().anyMatch(f->completeRadios(radios(landed,f)));
                if(!found){cancelConfig(d);d=configPage();configPages.clear();configPages.put(0,layout(d));firstPage=0;}
            }
        }
        Map<String,Boolean> original=new LinkedHashMap<>();Set<String> done=new HashSet<>();
        for(int attempt=0;attempt<2;attempt++) {
            String previous="";int same=0;
            for(int page=firstPage;page<CONFIG_PAGE_LIMIT;page++) {
                String sig=layout(d);same=sig.equals(previous)?same+1:0;previous=sig;configPages.put(page,sig);
                for(String field:fields) {
                    if(done.contains(field))continue;
                    Map<String,Element> radio=radios(d,field);if(!completeRadios(radio))continue;
                    boolean yes=selected(radio,field);original.putIfAbsent(field,yes);configFieldPages.put(field,page);
                    if(desired!=null&&desired.get(field)!=yes) {
                        beforeChange.accept(new LinkedHashMap<>(original));tap(radio.get(String.valueOf(desired.get(field))));
                        d=dump();var checked=radios(d,field);
                        if(!completeRadios(checked)||selected(checked,field)!=desired.get(field))
                            throw new IllegalStateException(field+" 配置点击后没有选中目标值");
                    }
                    done.add(field);progress.accept("配置：已核对 "+done.size()+" / "+fields.size()+" 项");
                }
                if(done.size()==fields.size()) {
                    if(desired==null)cancelConfig(d);else navigate(Objects.requireNonNull(exact(d,"OK")),"LIST");
                    return original;
                }
                if(same>=2||page+1==CONFIG_PAGE_LIMIT)break;
                scroll(true);d=dump();
            }
            if(firstPage==0)break;
            // 缓存路径命中后仍找不到目标：取消未提交草稿，只允许一次从顶部重新找。
            cancelConfig(d);d=configPage();resetConfigPath(d);firstPage=0;done.clear();
        }
        throw new IllegalStateException("未找到全部显隐开关，已停止；缺少 "+fields.stream().filter(f->!done.contains(f)).toList());
    }
    BigDecimal enter() {
        Document d=listPage();
        for(int i=0;i<35;i++){Element e=exact(d,profile.entryText);if(e!=null){BigDecimal t=clock();entryStart=t;navigate(e,"GAME");return t;}if(i<34){scroll(i>=18);d=dump();}}
        throw new IllegalStateException("游戏列表未找到精确名称："+profile.entryText);
    }
    VisibilityEvidence.Config waitConfig(BigDecimal start) {
        long deadline=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(45);
        while(System.nanoTime()<deadline){check.run();String logs=logs();var cfg=VisibilityEvidence.config(logs,start);if(cfg!=null&&VisibilityEvidence.loaded(logs,start,cfg.pid()))return cfg;pause(650);}
        throw new IllegalStateException("未取得本轮完整配置和加载完成日志");
    }
    void scene(String scene,String pid) {
        if(scene.equals("JOINED")||scene.equals("READY")){actionEvent("join",pid,"mg_common_player_in","isIn");}
        if(scene.equals("READY")){actionEvent("ready",pid,"mg_common_player_ready","isReady");}
        hideDebug();
        if(scene.equals("SETTINGS")){role("settings");pause(1200);}
    }
    /** 已加入时用宿主操作栏明确的准备按钮建立前置状态，游戏画布在RTL语言下可能左右互换。 */
    static Element nativeReady(Document page,String pkg) {
        Set<String> ready=Set.of("准备","Ready","جاهز"), leave=Set.of("退出游戏","Leave game","Leave Game","مغادرة");
        Element found=null;
        for(Element node:nodes(page)){
            if(!pkg.equals(node.getAttribute("package")) || !"android.widget.Button".equals(node.getAttribute("class"))
                    || !ready.contains(node.getAttribute("text")) || !(node.getParentNode() instanceof Element bar))continue;
            boolean paired=false;
            for(Node sibling=bar.getFirstChild();sibling!=null;sibling=sibling.getNextSibling())
                if(sibling instanceof Element other && pkg.equals(other.getAttribute("package"))
                        && "android.widget.Button".equals(other.getAttribute("class")) && leave.contains(other.getAttribute("text")))paired=true;
            if(!paired)continue;
            if(found!=null)throw new IllegalStateException("匹配到多个准备操作栏，未点击");
            if(!"true".equals(node.getAttribute("enabled")) || !"true".equals(node.getAttribute("clickable")))
                throw new IllegalStateException("当前准备控件还不可点");
            found=node;
        }
        return found;
    }
    static Element nativeJoin(Document page,String pkg,NativeControls controls){
        if (controls == null) return null;
        if(nodes(page).stream().noneMatch(n->controls.matches(n, pkg, controls.gameContainer())))return null;
        var found=nodes(page).stream().filter(n->pkg.equals(n.getAttribute("package"))&&"android.widget.Button".equals(n.getAttribute("class"))
                &&Set.of("加入游戏","Join Game","Join game").contains(n.getAttribute("text"))&&"true".equals(n.getAttribute("enabled"))&&"true".equals(n.getAttribute("clickable"))).toList();
        if(found.size()>1)throw new IllegalStateException("匹配到多个加入按钮，未点击");
        return found.isEmpty()?null:found.getFirst();
    }
    private void actionEvent(String role,String pid,String event,String field) {
        String self=VisibilityEvidence.selfId(logs(),entryStart,pid);if(self==null)throw new IllegalStateException("本轮缺少当前玩家身份，不能借其他玩家事件确认操作");
        Element button="ready".equals(role)?nativeReady(dump(),profile.packageName):"join".equals(role)&&!profile.points.containsKey("join")?nativeJoin(dump(),profile.packageName,profile.nativeControls):null;
        if(button!=null){
            int[] b=bounds(button);
            if(b[0]<0||b[1]<0||b[2]>profile.width||b[3]>profile.height||b[2]<=b[0]||b[3]<=b[1])
                throw new IllegalStateException("准备控件不在当前可见屏幕");
            foreground();
            progress.accept("通过原生"+("join".equals(role)?"加入":"准备")+"按钮建立场景，核对当前玩家上报");
        }
        BigDecimal start=clock();
        if(button==null)role(role);else navigate(button,"GAME");
        long until=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(12);
        while(System.nanoTime()<until){if(VisibilityEvidence.event(logs(),start,pid,event,field,true,self)){pause(1200);return;}pause(400);}
        throw new IllegalStateException("点击后未确认 "+event+"="+field+"，不采集错误场景");
    }
    void readyAfterPush(String pid) {
        long until=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(12);
        while(System.nanoTime()<until){
            String text=logs(),self=VisibilityEvidence.selfId(text,entryStart,pid);
            if(self!=null&&VisibilityEvidence.currentFlag(text,entryStart,pid,self,"mg_common_player_in","isIn")){
                if(!VisibilityEvidence.currentFlag(text,entryStart,pid,self,"mg_common_player_ready","isReady"))
                    actionEvent("ready",pid,"mg_common_player_ready","isReady");
                return;
            }
            pause(400);
        }
        throw new IllegalStateException("接口推送后未收到本轮本机玩家加入事件");
    }
    private void waitScene(String label,java.util.function.Predicate<String> ready){
        long until=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(25);
        while(System.nanoTime()<until){check.run();if(ready.test(logs()))return;pause(600);}
        throw new IllegalStateException("未确认"+label+"，不把错误场景当作完成");
    }
    void waitSelfCaptain(BigDecimal start,String pid,String self){
        waitScene("本机入座并成为队长",text->{
            String actual=VisibilityEvidence.selfId(text,entryStart,pid);
            if(actual!=null&&!actual.equals(self))throw new IllegalStateException("游戏标签本机UID与本轮手机账号不符");
            return self.equals(actual)&&VisibilityEvidence.currentFlag(text,start,pid,self,"mg_common_player_in","isIn")
                    &&VisibilityEvidence.currentFlag(text,start,pid,self,"mg_common_player_captain","isCaptain");
        });
    }
    void waitPlayers(BigDecimal start,String pid,List<String> ids){
        waitScene("其它指定玩家入座",text->ids.stream().allMatch(uid->VisibilityEvidence.currentFlag(text,start,pid,uid,"mg_common_player_in","isIn")));
    }
    void waitPlaying(BigDecimal start,String pid,String self){
        waitScene("本机进入对局",text->VisibilityEvidence.currentFlag(text,start,pid,self,"mg_common_player_playing","isPlaying"));
    }
    void waitRunaway(BigDecimal start,String pid,String uid){
        waitScene("指定AI退出对局",text->Boolean.FALSE.equals(VisibilityEvidence.currentValue(text,start,pid,uid,"mg_common_player_playing","isPlaying"))
                ||Boolean.FALSE.equals(VisibilityEvidence.currentValue(text,start,pid,uid,"mg_common_player_in","isIn")));
    }
    void waitSettlement(BigDecimal edge,String pid) {
        long until=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(30);
        while(System.nanoTime()<until){
            if(VisibilityEvidence.settled(logs(),edge,pid))return;
            pause(500);
        }
        throw new IllegalStateException("请求已发送，但没有本轮当前进程的结算上报");
    }
    void requirePeerCaptain(BigDecimal start,String pid,String peer){
        long until=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(12);
        while(System.nanoTime()<until){
            String text=logs(),self=VisibilityEvidence.selfId(text,start,pid);
            if(self!=null&&!self.equals(peer) && VisibilityEvidence.currentFlag(text,start,pid,peer,"mg_common_player_captain","isCaptain")
                    && !VisibilityEvidence.currentFlag(text,start,pid,self,"mg_common_player_captain","isCaptain"))return;
            pause(400);
        }
        throw new IllegalStateException("没有确认指定的另一名真人为当前队长，请核对房间与账号");
    }
    private int debugPixels(BufferedImage image) {
        int hits=0,color=profile.debugRgb,tolerance=Math.max(0,Math.min(profile.debugTolerance,15));
        // 用户指定的右上角开关控制右侧调试栏；底部宿主操作条不属于这个开关。
        for(int y=profile.height/5;y<profile.height*86/100;y+=3)for(int x=profile.width*82/100;x<profile.width;x+=3){
            int rgb=image.getRGB(x,y);if(Math.abs((rgb>>16&255)-(color>>16&255))<=tolerance&&Math.abs((rgb>>8&255)-(color>>8&255))<=tolerance&&Math.abs((rgb&255)-(color&255))<=tolerance)hits++;
        }return hits;
    }
    void hideDebug() {
        for(int i=0;i<3;i++){var image=screen(dir.resolve("debug-check.png"));if(debugPixels(image)<150)return;role("debug");pause(300);}
        if(debugPixels(screen(dir.resolve("debug-check.png")))>=150)throw new IllegalStateException("右侧黄色调试栏仍在，未保存为验收截图");
    }
    boolean capture(String name){hideDebug();pause(800);var image=screen(dir.resolve(name));if(debugPixels(image)>=150)throw new IllegalStateException("截图时调试按钮再次出现");return true;}
    void finish(){list();raw("-s",serial,"shell","rm","-f",remote);}
}
