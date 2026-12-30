package com.sudpanel.web;

import com.sudpanel.demo.AndroidDemoRuns;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/android-demo")
public class AndroidDemoController {
    private final AndroidDemoRuns runs;
    public AndroidDemoController(AndroidDemoRuns runs) { this.runs=runs; }
    public record Start(String suite,String serial) {}

    @PostMapping("/runs")
    public Map<String,String> start(@RequestBody Start body,HttpServletRequest req) throws IOException {
        LocalDeviceAccess.require(req);
        return Map.of("id",runs.start(body.suite(),body.serial()));
    }
    @GetMapping("/runs")
    public java.util.List<Map<String,String>> history(HttpServletRequest req) throws IOException {
        LocalDeviceAccess.require(req);
        return runs.history();
    }
    @GetMapping("/latest")
    public Map<String,Object> latest(HttpServletRequest req) throws IOException {
        LocalDeviceAccess.require(req);
        return runs.latest();
    }
    @GetMapping("/runs/{id}")
    public Map<String,Object> status(@PathVariable String id,HttpServletRequest req) throws IOException {
        LocalDeviceAccess.require(req);
        return runs.status(id);
    }
    @DeleteMapping("/runs/{id}")
    public Map<String,Boolean> delete(@PathVariable String id,HttpServletRequest req) throws IOException {
        LocalDeviceAccess.require(req);
        runs.delete(id);
        return Map.of("deleted",true);
    }
    @GetMapping("/runs/{id}/report")
    public org.springframework.http.ResponseEntity<?> report(@PathVariable String id,HttpServletRequest req) throws IOException {
        LocalDeviceAccess.require(req);
        var snapshot = runs.status(id);
        if (!snapshot.containsKey("report")) throw new IllegalStateException("报告尚未生成");
        return org.springframework.http.ResponseEntity.ok()
                .header("Content-Disposition", "attachment; filename=android-demo-"+id+".json")
                .header("Cache-Control","no-store").body(snapshot.get("report"));
    }
    @PostMapping("/runs/{id}/retry")
    public Map<String,String> retry(@PathVariable String id,@RequestBody Start body,HttpServletRequest req) throws IOException {
        LocalDeviceAccess.require(req);
        return Map.of("id",runs.retry(id,body.serial()));
    }
    @PostMapping("/runs/{id}/stop")
    public Map<String,Boolean> stop(@PathVariable String id,HttpServletRequest req) {
        LocalDeviceAccess.require(req);
        runs.stop(id);
        return Map.of("requested",true);
    }
}
