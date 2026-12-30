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
    private BigDecimal processSeenUptime;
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
    String logs(){clock();String pid=targetPid();
        String s=raw("-s",serial,"logcat","-d","--pid",pid,"-v","epoch","-v","usec");BigDecimal end=clock();if(s.length()>8*1024*1024)throw new IllegalStateException("目标应用日志超限，不能证明完整配置");for(var line:VisibilityEvidence.lines(s,BigDecimal.ZERO))if(line.time().compareTo(end)>0)throw new IllegalStateException("日志含晚于设备读取时刻的记录，时间范围不可确认");return s;}

    private List<String> queryPids() {
        check.run();commandCount++;
        var result=adb.raw(List.of("-s",serial,"shell","pidof",profile.packageName));
        if(result==null)throw new IllegalStateException("读取目标应用 PID 失败：设备命令无返回");
        String out=Objects.toString(result.out(),"").strip();
        String err=Objects.toString(result.err(),"").strip();
        if(result.exitCode()==1 && out.isEmpty() && err.isEmpty())return List.of();
        if(!result.ok())throw new IllegalStateException("读取目标应用 PID 的设备命令失败（退出码 "+result.exitCode()+"）");
        if(out.isEmpty())return List.of();
        if(out.matches("[1-9]\\d*(?:\\s+[1-9]\\d*)*"))return List.of(out.split("\\s+"));
        throw new IllegalStateException("目标应用 PID 输出格式异常，未采用部分结果");
    }

    private String targetPid() {
        var candidates=queryPids();
        boolean recheck=candidates.size()!=1;
        boolean sawMultiple=candidates.size()>1;
        if(recheck && process==null)
            throw new IllegalStateException(sawMultiple?"目标应用同时返回多个 PID，本轮尚未绑定进程":"未找到目标应用 PID，本轮尚未绑定进程");
        for(int i=0;candidates.size()!=1 && i<2;i++){
            pause(120);candidates=queryPids();
            sawMultiple|=candidates.size()>1;
        }
        if(candidates.size()!=1)
            throw new IllegalStateException(sawMultiple?"目标应用返回多个 PID，复核后仍无唯一进程":"目标应用 PID 连续三次为空，本轮日志进程不可用");
        String pid=candidates.getFirst();
        if(process!=null && !process.equals(pid))throw new IllegalStateException("目标应用 PID 已更换，停止沿用当前日志证据");
        if(recheck){
            clock();
            if(!targetFocused())throw new IllegalStateException("重新读到 PID，但目标应用已不在前台，停止采集");
            String proof=raw("-s",serial,"shell","cat /proc/"+pid+"/stat && getconf CLK_TCK");
            if(!existedBeforeBinding(proof,pid,processSeenUptime))
                throw new IllegalStateException("重新读到 PID，但无法证明仍是本轮原进程，停止采集");
        }
        if(process==null){process=pid;processSeenUptime=lastUptime;}
        return pid;
    }

    /** Linux proc stat 第22项为自开机以来的启动 ticks。同一个数字 PID 仍可能已复用。 */
    static boolean existedBeforeBinding(String proof,String pid,BigDecimal firstUptime) {
        if(proof==null || firstUptime==null)return false;
        String[] lines=proof.strip().split("\\R");
        if(lines.length!=2 || !lines[0].startsWith(pid+" (") || !lines[1].matches("[1-9]\\d{0,5}"))return false;
        int end=lines[0].lastIndexOf(')');
        if(end<0)return false;
        String[] fields=lines[0].substring(end+1).strip().split("\\s+");
        if(fields.length<=19 || !fields[19].matches("[1-9]\\d{0,18}"))return false;
        return new BigDecimal(fields[19]).compareTo(firstUptime.multiply(new BigDecimal(lines[1])))<0;
    }
    BufferedImage screen(Path path) {
        check.run();commandCount++;if(!adb.screencap(serial,path.toString()))throw new IllegalStateException("截图失败");
        try{BufferedImage im=ImageIO.read(path.toFile());if(im==null||im.getWidth()!=profile.width||im.getHeight()!=profile.height)throw new IllegalStateException("设备尺寸或方向与本机标定不一致，已停止点击");return im;}catch(IOException e){throw new IllegalStateException("截图不可读",e);}
    }
    private boolean targetFocused(){return raw("-s",serial,"shell","dumpsys","window").lines().anyMatch(l->l.contains("mCurrentFocus=")&&l.contains(profile.packageName+"/"));}
    void foreground(){if(!targetFocused())throw new IllegalStateException("应用不在前台或有系统窗口覆盖，已停止坐标点击");}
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
        Document page = listPage();
        for (boolean down : new boolean[]{false, true}) {
            String previous = null;
            int repeats = 0;
            for (int swipes = 0; swipes <= 65; swipes++) {
                Element entry = exact(page, profile.entryText());
                if (entry != null) {
                    entryStart = clock();
                    navigate(entry, "GAME");
                    return entryStart;
                }
                String visible = layout(page);
                repeats = visible.equals(previous) ? repeats + 1 : 0;
                if (repeats >= 2 || swipes == 65) break;
                previous = visible;
                scroll(down);
                page = dump();
            }
        }
        throw new IllegalStateException("游戏列表未找到精确名称："+profile.entryText);
    }
    VisibilityEvidence.Config waitConfig(BigDecimal start) {
        long deadline=System.nanoTime()+java.util.concurrent.TimeUnit.SECONDS.toNanos(45);
        while(System.nanoTime()<deadline){check.run();String logs=logs();var cfg=VisibilityEvidence.config(logs,start);if(cfg!=null&&VisibilityEvidence.loaded(logs,start,cfg.pid()))return cfg;pause(650);}
        throw new IllegalStateException("未取得本轮完整配置和加载完成日志");
    }
    void scene(String scene,String pid) {
        if(!scene.equals("LOBBY")&&!scene.equals("SETTINGS"))
            throw new IllegalArgumentException("玩家状态必须通过显隐接口构造");
        hideDebug();
        if(scene.equals("SETTINGS")){role("settings");pause(1200);}
    }

    enum PlayerAction {
        JOIN("入座","user_in_batch","mg_common_player_in","isIn",true),
        LEAVE("退座","user_out","mg_common_player_in","isIn",false),
        READY("准备","user_ready","mg_common_player_ready","isReady",true),
        CANCEL_READY("取消准备","user_ready","mg_common_player_ready","isReady",false);

        final String label, requestEvent, notification, flag;
        final boolean expected;
        PlayerAction(String label,String requestEvent,String notification,String flag,boolean expected) {
            this.label=label;this.requestEvent=requestEvent;this.notification=notification;this.flag=flag;this.expected=expected;
        }
    }

    void requireSelfIdentity(String pid,String self) {
        if(self==null||self.isBlank())throw new IllegalArgumentException("请在游戏标签填写本机玩家UID");
        waitScene("本轮本机玩家身份",text -> matchesSelf(text,pid,self));
    }

    private boolean matchesSelf(String text,String pid,String self) {
        String actual=VisibilityEvidence.selfId(text,entryStart,pid);
        if(actual!=null&&!actual.equals(self))throw new IllegalStateException("游戏标签本机UID与本轮手机账号不符");
        return self.equals(actual);
    }

    void waitSelfState(BigDecimal edge,String pid,String self,PlayerAction action) {
        waitScene("本轮本机玩家"+action.label+"上报",text -> matchesSelf(text,pid,self)
                && Boolean.valueOf(action.expected).equals(VisibilityEvidence.currentValue(
                        text,edge,pid,self,action.notification,action.flag)));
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
            // 本机身份来自本轮进场，上座和队长变更则必须是本次推送后的事件。
            String text=logs(),self=VisibilityEvidence.selfId(text,entryStart,pid);
            if(self!=null&&!self.equals(peer) && VisibilityEvidence.currentFlag(text,start,pid,peer,"mg_common_player_captain","isCaptain")
                    && !VisibilityEvidence.currentFlag(text,start,pid,self,"mg_common_player_captain","isCaptain"))return;
            pause(400);
        }
        throw new IllegalStateException("没有确认指定的另一名真人为当前队长，请核对房间与账号");
    }
    private VisibilityDebugBar.State debugState(BufferedImage image) {
        return VisibilityDebugBar.classify(image,profile.debugRgb,profile.debugTolerance);
    }

    void hideDebug() {
        VisibilityDebugBar.State previous=null;
        boolean tapped=false;
        // 确认可见后只切一次。等待期间仅观察，避免上一击生效较慢时又把栏打开。
        for(int i=0;i<6;i++){
            var state=debugState(screen(dir.resolve("debug-check.png")));
            if(state==VisibilityDebugBar.State.CLEAR && (i==0 || previous==state))return;
            if(!tapped && i<4 && state==VisibilityDebugBar.State.VISIBLE && previous==state){
                role("debug");
                tapped=true;
            }
            previous=state;
            if(i<5)pause(250);
        }
        throw new IllegalStateException(tapped?"已切换一次调试栏，未能确认它已隐藏，未保存验收截图":
                "未能可靠辨认右侧调试栏，未切换或保存验收截图");
    }
    boolean capture(String name) {
        hideDebug();pause(800);
        try {
            Path pending=Files.createTempDirectory(dir,".pending-capture-");
            Path stage=pending.resolve(name);
            try {
                var image=screen(stage);
                if(debugState(image)!=VisibilityDebugBar.State.CLEAR)
                    throw new IllegalStateException("截图中仍有或可能有宿主调试栏，未采用该图");
                Files.move(stage,dir.resolve(name),StandardCopyOption.REPLACE_EXISTING,StandardCopyOption.ATOMIC_MOVE);
                return true;
            } finally {
                Files.deleteIfExists(stage);
                Files.deleteIfExists(pending);
            }
        }catch(IOException error){throw new IllegalStateException("无法保存已核对的显隐截图",error);}
    }
    void finish(){list();raw("-s",serial,"shell","rm","-f",remote);}
}
