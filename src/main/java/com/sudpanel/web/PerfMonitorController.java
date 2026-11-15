package com.sudpanel.web;

import com.sudpanel.perf.PerfMonitorService;
import com.sudpanel.perf.PerfMonitorRecords;
import jakarta.servlet.http.HttpServletRequest;
import java.net.InetAddress;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

/** 独立实时监测入口；仅允许真实回环连接，忽略转发地址头。 */
@RestController
@RequestMapping("/api/monitor")
public class PerfMonitorController {
    private final PerfMonitorService monitor;
    public PerfMonitorController(PerfMonitorService monitor) { this.monitor = monitor; }
    public record StartRequest(String device, String packageName, Long sampleIntervalMs) {}
    public record SaveRequest(String gameName, String note, String saveKey) {}

    @GetMapping
    public PerfMonitorService.Snapshot state(HttpServletRequest request) {
        local(request); return monitor.snapshot();
    }

    @GetMapping("/options")
    public PerfMonitorService.Options options(@RequestParam(required = false) String device, HttpServletRequest request) {
        local(request); return monitor.options(device);
    }

    @PostMapping("/start")
    public PerfMonitorService.Snapshot start(@RequestBody StartRequest body, HttpServletRequest request) {
        local(request);
        if (body == null) throw new IllegalArgumentException("请选择设备和目标应用");
        return monitor.start(body.device(), body.packageName(), body.sampleIntervalMs());
    }

    @PostMapping("/{sessionId}/stop")
    public PerfMonitorService.Snapshot stop(@PathVariable String sessionId, HttpServletRequest request) {
        local(request); return monitor.stop(sessionId);
    }

    @PostMapping("/{sessionId}/clear")
    public PerfMonitorService.Snapshot clear(@PathVariable String sessionId, HttpServletRequest request) {
        local(request); return monitor.clear(sessionId);
    }

    @PostMapping("/{sessionId}/save")
    public PerfMonitorRecords.Summary save(@PathVariable String sessionId, @RequestBody SaveRequest body, HttpServletRequest request) {
        local(request);
        if (body == null) throw new IllegalArgumentException("请填写游戏名称");
        return monitor.save(sessionId, body.gameName(), body.note(), body.saveKey());
    }

    @GetMapping("/records")
    public PerfMonitorRecords.Page records(@RequestParam(defaultValue = "0") int offset, HttpServletRequest request) {
        local(request); return monitor.records(offset);
    }

    @GetMapping("/records/{id}")
    public PerfMonitorRecords.Detail record(@PathVariable String id, @RequestParam(defaultValue = "0") int offset, HttpServletRequest request) {
        local(request); return monitor.record(id, offset);
    }

    @DeleteMapping("/records/{id}")
    public java.util.Map<String, Boolean> deleteRecord(@PathVariable String id, HttpServletRequest request) {
        local(request); monitor.deleteRecord(id); return java.util.Map.of("ok", true);
    }

    @PostMapping("/{sessionId}/resume")
    public PerfMonitorService.Snapshot resume(@PathVariable String sessionId,HttpServletRequest request){local(request);return monitor.resume(sessionId);}

    @GetMapping("/{sessionId}/export")
    public org.springframework.http.ResponseEntity<byte[]> exportCurrent(@PathVariable String sessionId,@RequestParam(defaultValue="csv") String format,HttpServletRequest request){
        local(request);return download(monitor.currentArchive(sessionId),null,format,"current-"+sessionId);
    }
    @GetMapping("/records/{id}/export")
    public org.springframework.http.ResponseEntity<byte[]> exportRecord(@PathVariable String id,@RequestParam(defaultValue="csv") String format,HttpServletRequest request){
        local(request);var saved=monitor.savedExport(id);return download(saved.archive(),saved.record(),format,id);
    }
    private org.springframework.http.ResponseEntity<byte[]> download(PerfMonitorRecords.Archive archive,Object metadata,String format,String id){
        if(!java.util.Set.of("csv","zip","html").contains(format))throw new IllegalArgumentException("导出格式只支持csv、zip或html");
        // html：自包含单文件报告（曲线 + 统计 + 抽样明细）。CSV/ZIP 保持原样，便于既有脚本继续用。
        byte[] body;
        String contentType;
        if("zip".equals(format)){
            body=com.sudpanel.perf.PerfMonitorExport.zip(archive,metadata);
            contentType="application/zip";
        }else if("html".equals(format)){
            String game=metadata instanceof PerfMonitorRecords.Summary s?s.gameName():null;
            body=com.sudpanel.perf.PerfMonitorHtml.render(archive,game).getBytes(java.nio.charset.StandardCharsets.UTF_8);
            contentType="text/html;charset=UTF-8";
        }else{
            body=com.sudpanel.perf.PerfMonitorExport.csv(archive);
            contentType="text/csv;charset=UTF-8";
        }
        return org.springframework.http.ResponseEntity.ok().header("Cache-Control","no-store").header("X-Content-Type-Options","nosniff")
                .header("Content-Disposition","attachment; filename=\"SudPanel-monitor-"+id+"."+format+"\"")
                .contentType(org.springframework.http.MediaType.parseMediaType(contentType)).body(body);
    }

    private static void local(HttpServletRequest request) {
        try { if (InetAddress.getByName(request.getRemoteAddr()).isLoopbackAddress()) return; }
        catch (Exception ignored) { }
        throw new ResponseStatusException(HttpStatus.FORBIDDEN, "实时监测仅允许本机访问");
    }
}
