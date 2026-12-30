package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.config.AppProperties;
import com.sudpanel.perf.PerfDeviceLayout;
import java.nio.file.*;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import javax.imageio.ImageIO;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/** 用户对当前手机截图点选；仅保存本游戏的两个设置入口，不自动寻找或点击。 */
@Service
public class VisibilityCalibration {
    public record CaptureInput(Long gameId,String deviceSerial,String role) {}
    public record PointInput(String captureId,Integer x,Integer y) {}
    public record View(long gameId,String gameName,int width,int height,Integer rotation,Map<String,VisibilityDevice.Point> points) {}
    public record Capture(String id,String role,int width,int height,int rotation,String image,VisibilityDevice.Point point) {}
    private record Ticket(long gameId,String name,String role,VisibilityDevice.Profile profile,PerfDeviceLayout layout,String revision,Instant expires) {}
    private final AdbClient adb;private final ObjectMapper json;private final JdbcTemplate db;private final Path base;
    private final Map<String,Ticket> tickets=new LinkedHashMap<>();
    public VisibilityCalibration(AdbClient adb,ObjectMapper json,JdbcTemplate db,AppProperties props){
        this.adb=adb;this.json=json;this.db=db;this.base=Path.of(props.resourceIdFile()).toAbsolutePath().getParent().resolve("ui-visibility.json");
    }
    private String game(long id){
        if(id<=0)throw new IllegalArgumentException("请选择有效游戏");
        var names=db.queryForList("SELECT name FROM perf_game WHERE id=?",String.class,id);
        if(names.size()!=1)throw new IllegalArgumentException("游戏已删除");return names.getFirst();
    }
    private Path target(long id){return base.resolveSibling("ui-visibility-"+id+".json");}
    private static void safe(Path p){if(Files.isSymbolicLink(p)||Files.isSymbolicLink(p.getParent()))throw new IllegalStateException("标定配置路径异常");}
    private static VisibilityDevice.Profile read(ObjectMapper mapper, Path p){
        safe(p);try{var profile=mapper.readValue(Files.readString(p),VisibilityDevice.Profile.class);
            if(profile.points()==null||!profile.points().keySet().containsAll(List.of("exit","debug")))throw new IllegalStateException("宿主退出或调试入口尚未标定");
            return profile;
        }catch(java.io.IOException e){throw new IllegalStateException("基础布局未标定或配置损坏，不能猜测坐标",e);}
    }
    private VisibilityDevice.Profile basis(long id,String name){
        return profileForRun(json, base, read(json, base), id, name);
    }

    static VisibilityDevice.Profile profileForRun(ObjectMapper mapper, Path baseFile, VisibilityDevice.Profile p,
                                                   long id, String name) {
        Path gameFile = baseFile.resolveSibling("ui-visibility-" + id + ".json");
        safe(gameFile);
        if (Files.exists(gameFile, LinkOption.NOFOLLOW_LINKS)) {
            var saved = read(mapper, gameFile);
            if (!name.equals(saved.entryText())) throw new IllegalStateException(name + " 的标定入口与游戏名称不符");
            if (!Objects.equals(p.deviceSerial(), saved.deviceSerial()) || !Objects.equals(p.packageName(), saved.packageName())
                    || p.width() != saved.width() || p.height() != saved.height())
                throw new IllegalStateException(name + " 的游戏标定与当前宿主或设备不一致");
            return saved;
        }
        if (name.equals(p.entryText())) return p;
        // 共用的是宿主操作栏；新游戏绝不继承另一个游戏画布的加入、设置等位置。
        return new VisibilityDevice.Profile(name,name,p.packageName(),p.deviceSerial(),p.width(),p.height(),
                Map.of("exit",p.points().get("exit"),"debug",p.points().get("debug")),p.debugRgb(),p.debugTolerance(),p.calibrationLayout(),p.nativeControls());
    }
    private String revision(long id){
        try{var digest=MessageDigest.getInstance("SHA-256");
            for(Path p:List.of(base,target(id))){safe(p);digest.update((byte)(Files.exists(p)?1:0));if(Files.exists(p))digest.update(Files.readAllBytes(p));}
            return HexFormat.of().formatHex(digest.digest());
        }catch(Exception e){throw new IllegalStateException("标定版本不可读",e);}
    }
    public synchronized View view(long id){
        String name=game(id);var p=basis(id,name);Map<String,VisibilityDevice.Point> points=new LinkedHashMap<>();
        for(String role:List.of("settings","gameSettings"))if(p.points().containsKey(role))points.put(role,p.points().get(role));
        return new View(id,name,p.width(),p.height(),p.calibrationLayout()==null?null:p.calibrationLayout().rotation(),points);
    }
    private void foreground(VisibilityDevice.Profile p){
        var result=adb.shell(p.deviceSerial(),"dumpsys window",10);
        if(result==null||!result.ok()||result.out().lines().noneMatch(l->l.contains("mCurrentFocus=")&&l.contains(p.packageName()+"/")))
            throw new IllegalStateException("请先在手机打开当前游戏的大厅或对局画面");
    }
    private PerfDeviceLayout layout(VisibilityDevice.Profile p){
        var l=PerfDeviceLayout.read(adb,p.deviceSerial());
        if(!l.known())throw new IllegalStateException("无法确认当前设备尺寸与方向，请检查连接");
        return l;
    }
    public synchronized Capture capture(CaptureInput input){
        if(input==null||input.gameId()==null||!Set.of("settings","gameSettings").contains(Objects.toString(input.role(),"")))
            throw new IllegalArgumentException("请选择大厅设置或对局内设置");
        String name=game(input.gameId()),version=revision(input.gameId());var p=basis(input.gameId(),name);
        if(!Objects.equals(input.deviceSerial(),p.deviceSerial()))throw new IllegalArgumentException("当前手机与宿主基础布局标定不一致，需先完成该手机的基础标定");
        var before=layout(p);foreground(p);Path screenshot=null;
        try{
            screenshot=Files.createTempFile("sudpanel-calibration-",".png");
            if(!adb.screencap(p.deviceSerial(),screenshot.toString()))throw new IllegalStateException("读取手机截图失败");
            var im=ImageIO.read(screenshot.toFile());if(im==null)throw new IllegalStateException("手机截图不可读");
            if(im.getWidth()!=p.width()||im.getHeight()!=p.height())throw new IllegalStateException("屏幕尺寸与宿主基础布局不一致，需先重新标定基础布局");
            if(!before.matches(layout(p)))throw new IllegalStateException("截图期间屏幕方向发生变化，请重新截图");
            byte[] bytes=Files.readAllBytes(screenshot);if(bytes.length>12*1024*1024)throw new IllegalStateException("截图过大，请调整设备分辨率");
            tickets.entrySet().removeIf(e->e.getValue().expires().isBefore(Instant.now()));
            while(tickets.size()>=8)tickets.remove(tickets.keySet().iterator().next());
            if(!version.equals(revision(input.gameId())))throw new IllegalStateException("截图期间标定已更新，请重新截图");
            String id=UUID.randomUUID().toString();tickets.put(id,new Ticket(input.gameId(),name,input.role(),p,before,version,Instant.now().plusSeconds(600)));
            return new Capture(id,input.role(),im.getWidth(),im.getHeight(),before.rotation(),"data:image/png;base64,"+Base64.getEncoder().encodeToString(bytes),p.points().get(input.role()));
        }catch(java.io.IOException e){throw new IllegalStateException("读取手机截图失败",e);}
        finally{if(screenshot!=null)try{Files.deleteIfExists(screenshot);}catch(java.io.IOException ignored){}}
    }
    private Ticket ticket(PointInput input){
        var t=input==null?null:tickets.get(input.captureId());
        if(t==null||t.expires().isBefore(Instant.now()))throw new IllegalStateException("截图已过期，请重新读取手机截图");
        if(input.x()==null||input.y()==null||input.x()<0||input.y()<0||input.x()>=t.profile().width()||input.y()>=t.profile().height())
            throw new IllegalArgumentException("请在截图范围内选择按钮位置");
        if(!t.name().equals(game(t.gameId()))||!t.revision().equals(revision(t.gameId())))throw new IllegalStateException("标定已被另一窗口更新，请重新截图");
        foreground(t.profile());if(!t.layout().matches(layout(t.profile())))throw new IllegalStateException("设备尺寸或方向已变化，请重新截图标定");
        return t;
    }
    public synchronized Map<String,Boolean> tryPoint(PointInput input){
        var t=ticket(input);
        var r=adb.raw(List.of("-s",t.profile().deviceSerial(),"shell","input","tap",input.x().toString(),input.y().toString()));
        if(r==null||!r.ok())throw new IllegalStateException("试点指令未成功执行，请检查手机连接");
        return Map.of("sent",true); // 只证明点击已发送，菜单是否打开由用户确认。
    }
    public synchronized View save(PointInput input){
        var t=ticket(input);var p=t.profile();var points=new LinkedHashMap<>(p.points());
        points.put(t.role(),new VisibilityDevice.Point(input.x(),input.y()));
        var saved=new VisibilityDevice.Profile(t.name(),t.name(),p.packageName(),p.deviceSerial(),p.width(),p.height(),Map.copyOf(points),p.debugRgb(),p.debugTolerance(),t.layout(),p.nativeControls());
        Path target=target(t.gameId()),tmp=null;
        try{safe(target);tmp=Files.createTempFile(target.getParent(),".visibility-calibration-",".json");
            Files.writeString(tmp,json.writerWithDefaultPrettyPrinter().writeValueAsString(saved));
            try{Files.move(tmp,target,StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);}
            catch(AtomicMoveNotSupportedException e){Files.move(tmp,target,StandardCopyOption.REPLACE_EXISTING);}
            tickets.remove(input.captureId());return view(t.gameId());
        }catch(java.io.IOException e){throw new IllegalStateException("保存标定失败，原配置未替换",e);}
        finally{if(tmp!=null)try{Files.deleteIfExists(tmp);}catch(java.io.IOException ignored){}}
    }
}
