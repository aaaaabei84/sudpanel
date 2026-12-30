package com.sudpanel.visibility;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import com.sudpanel.web.LocalDeviceAccess;
import java.util.*;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;

@RestController @RequestMapping("/api/visibility")
public class VisibilityController {
    private final VisibilityService service;
    public VisibilityController(VisibilityService service){this.service=service;}
    @GetMapping("/games/{game}/calibration") public VisibilityCalibration.View calibration(@PathVariable long game,HttpServletRequest r){local(r);return service.calibration(game);}
    @PostMapping("/calibration/capture") public ResponseEntity<VisibilityCalibration.Capture> capture(@RequestBody VisibilityCalibration.CaptureInput input,HttpServletRequest r){local(r);return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.captureCalibration(input));}
    @PostMapping("/calibration/try") public Map<String,Boolean> tryPoint(@RequestBody VisibilityCalibration.PointInput input,HttpServletRequest r){local(r);return service.tryCalibration(input);}
    @PutMapping("/calibration") public VisibilityCalibration.View saveCalibration(@RequestBody VisibilityCalibration.PointInput input,HttpServletRequest r){local(r);return service.saveCalibration(input);}
    public record GameValue(String mgid){}
    public record RoomCheck(long revision,boolean confirmed){}
    public record DeleteRecord(long expectedRevision,boolean confirmed){}
    @PutMapping("/games/{game}") public Map<String,Boolean> game(@PathVariable long game,@RequestBody Map<String,Object> value,HttpServletRequest r){
        local(r);service.saveGameConfiguration(game,value);return Map.of("ok",true);
    }
    @PostMapping("/runs/{id}/room-checked") public JsonNode room(@PathVariable String id,@RequestBody RoomCheck check,HttpServletRequest r){
        local(r);if(!check.confirmed())throw new IllegalArgumentException("请先人工核对房间已收尾");
        return service.acknowledgeRoom(id,check.revision());
    }
    @GetMapping("/options") public Map<String,Object> options(HttpServletRequest r){local(r);return service.options();}
    @GetMapping("/runs") public List<JsonNode> list(HttpServletRequest r){local(r);return service.list();}
    @GetMapping("/runs/{id}") public JsonNode get(@PathVariable String id,HttpServletRequest r){local(r);return service.get(id);}
    @DeleteMapping("/runs/{id}") public VisibilityService.DeleteResult delete(@PathVariable String id,@RequestBody DeleteRecord input,HttpServletRequest r){
        local(r);if(!input.confirmed())throw new IllegalArgumentException("请确认删除记录及其截图、日志");
        return service.delete(id,input.expectedRevision());
    }
    @PostMapping("/runs") public JsonNode start(@RequestBody VisibilityService.Start input,HttpServletRequest r){local(r);return service.start(input);}
    public record Resume(long expectedRevision,boolean confirmed,String deviceSerial) {}
    @PostMapping("/runs/{id}/resume") public JsonNode resume(@PathVariable String id,@RequestBody Resume input,HttpServletRequest r){
        local(r);return service.resume(id,input.expectedRevision(),input.confirmed(),input.deviceSerial());
    }
    @PostMapping("/runs/{id}/stop") public JsonNode stop(@PathVariable String id,HttpServletRequest r){local(r);return service.stop(id);}
    @PostMapping("/runs/{id}/restore") public JsonNode restore(@PathVariable String id,HttpServletRequest r){local(r);return service.restore(id);}
    @PutMapping("/runs/{id}/review") public JsonNode review(@PathVariable String id,@RequestBody VisibilityService.Review input,HttpServletRequest r){local(r);return service.review(id,input);}
    @GetMapping("/runs/{id}/files/{name}") public ResponseEntity<FileSystemResource> file(@PathVariable String id,@PathVariable String name,HttpServletRequest r){local(r);var p=service.file(id,name);String type=name.endsWith(".png")?"image/png":name.endsWith(".json")?"application/json":"text/plain;charset=UTF-8";return ResponseEntity.ok().header("Cache-Control","no-store").header("X-Content-Type-Options","nosniff").header("Content-Security-Policy","default-src 'none'").contentType(MediaType.parseMediaType(type)).body(new FileSystemResource(p));}
    static void local(HttpServletRequest request){LocalDeviceAccess.require(request);}
}
