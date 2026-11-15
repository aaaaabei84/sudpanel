package com.sudpanel.walkthrough;

import com.sudpanel.model.TestPoint;
import com.sudpanel.walkthrough.WalkthroughService.*;
import java.util.List;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

/** 统一人工走查入口；旧功能测试REST及历史保持独立兼容。 */
@RestController
@RequestMapping("/api/walkthrough")
public class WalkthroughController {
    private final WalkthroughService service;
    public WalkthroughController(WalkthroughService service){this.service=service;}
    @GetMapping("/runs") public List<WalkRun> list(){return service.list();}
    @PostMapping("/runs") public WalkRun start(@RequestBody StartRequest input){return service.start(input);}
    @GetMapping("/runs/{id}") public WalkRun get(@PathVariable long id){return service.get(id);}
    @PostMapping("/runs/{id}/capture") public WalkRun capture(@PathVariable long id,@RequestBody ActionRequest input){return service.capture(id,input);}
    @PostMapping("/runs/{id}/judge") public WalkRun judge(@PathVariable long id,@RequestBody ActionRequest input){return service.judge(id,input);}
    @PostMapping("/runs/{id}/skip") public WalkRun skip(@PathVariable long id,@RequestBody ActionRequest input){return service.skip(id,input);}
    @PostMapping("/runs/{id}/pause") public WalkRun pause(@PathVariable long id,@RequestBody ActionRequest input){return service.pause(id,input);}
    @PostMapping("/runs/{id}/resume") public WalkRun resume(@PathVariable long id,@RequestBody ActionRequest input){return service.resume(id,input);}
    @PostMapping("/runs/{id}/stop") public WalkRun stop(@PathVariable long id,@RequestBody ActionRequest input){return service.stop(id,input);}
    @GetMapping("/points") public List<TestPoint> points(@RequestParam(defaultValue="false") boolean all){return service.pointList(all);}
    @PostMapping("/points") public TestPoint createPoint(@RequestBody TestPoint point){return service.createPoint(point);}
    @PutMapping("/points/{id}") public TestPoint updatePoint(@PathVariable long id,@RequestBody TestPoint point){return service.updatePoint(id,point);}
    @DeleteMapping("/points/{id}") public ResponseEntity<Void> deletePoint(@PathVariable long id){service.deletePoint(id);return ResponseEntity.noContent().build();}
    @GetMapping("/configs") public List<WalkConfig> configs(){return service.configs();}
    @PostMapping("/configs") public WalkConfig createConfig(@RequestBody ConfigInput input){return service.createConfig(input);}
    @PutMapping("/configs/{id}") public WalkConfig updateConfig(@PathVariable long id,@RequestBody ConfigInput input){return service.updateConfig(id,input);}
    @DeleteMapping("/configs/{id}") public ResponseEntity<Void> deleteConfig(@PathVariable long id){service.deleteConfig(id);return ResponseEntity.noContent().build();}

    @GetMapping(value="/runs/{id}/report",produces="text/html;charset=UTF-8")
    public ResponseEntity<String> report(@PathVariable long id){
        WalkRun run=service.get(id);
        StringBuilder body=new StringBuilder("<!doctype html><html lang=\"zh-CN\"><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>人工走查报告</title><style>body{font:15px system-ui;margin:32px;line-height:1.6;color:#172033}table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:8px;text-align:left}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f1f5f9;padding:12px}summary{cursor:pointer}small{color:#475569}</style><h1>人工走查报告 #").append(id).append("</h1>");
        body.append("<p>游戏：").append(escape(run.gameName())).append(" · 测试版本：").append(escape(run.appVersion())).append(" · 环境：").append(escape(run.environment())).append("</p><p>状态：").append(escape(run.status())).append(" · 已判定：").append(run.done()).append('/').append(run.total()).append("</p><p>开始：").append(escape(run.startTime())).append(" · 结束：").append(escape(run.endTime())).append("</p><p>").append(escape(run.note())).append("</p><p><small>本报告包含本机原始日志，分享前请核对敏感内容。日志命中不代表游戏行为通过，所有结果均由人工判定。</small></p><table><thead><tr><th>方向</th><th>测试点</th><th>状态名</th><th>结果</th><th>备注</th></tr></thead><tbody>");
        for(WalkResult r:run.results()){
            body.append("<tr><td>").append(escape(r.point().direction().name())).append("</td><td>").append(escape(r.point().description())).append("</td><td>").append(escape(r.point().stateName())).append("</td><td>").append(escape(r.result())).append("</td><td>").append(escape(r.note())).append("</td></tr>");
        }
        body.append("</tbody></table><h2>逐次采集证据</h2>");
        for(WalkAttempt a:run.attempts())body.append("<details><summary>测试点 #").append(a.pointId()).append(" · 第 ").append(a.ordinal()).append(" 次采集 · 命中 ").append(a.hitCount()).append(" 行</summary><p>").append(escape(a.startedAt())).append(" — ").append(escape(a.endedAt())).append("</p><p>").append(escape(a.warning())).append("</p><pre>").append(escape(a.log())).append("</pre></details>");
        return ResponseEntity.ok().header("Cache-Control","no-store").header("X-Content-Type-Options","nosniff").header("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'").body(body.append("</html>").toString());
    }
    @GetMapping(value="/runs/{id}/export",produces="text/csv;charset=UTF-8")
    public ResponseEntity<String> export(@PathVariable long id){
        WalkRun run=service.get(id);StringBuilder csv=new StringBuilder("\ufeff方向,测试点,状态名,结果,备注,判定时间,采集编号,日志\r\n");
        for(WalkResult r:run.results()){
            csv.append(cell(r.point().direction().name())).append(',').append(cell(r.point().description())).append(',').append(cell(r.point().stateName())).append(',').append(cell(r.result())).append(',').append(cell(r.note())).append(',').append(cell(r.createdAt())).append(',').append(r.attemptId()==null?"":r.attemptId()).append(',').append(cell(r.log())).append("\r\n");
        }
        return ResponseEntity.ok().header("Cache-Control","no-store").header("X-Content-Type-Options","nosniff").header("Content-Disposition","attachment; filename=\"walkthrough-"+id+".csv\"").body(csv.toString());
    }
    private static String escape(String text){return text==null?"":text.replace("&","&amp;").replace("<","&lt;").replace(">","&gt;").replace("\"","&quot;").replace("'","&#39;");}
    private static String cell(String text){String s=text==null?"":text;String stripped=s.stripLeading();if(!stripped.isEmpty()&&"=+-@".indexOf(stripped.charAt(0))>=0)s="'"+s;return "\""+s.replace("\"","\"\"")+"\"";}
}
