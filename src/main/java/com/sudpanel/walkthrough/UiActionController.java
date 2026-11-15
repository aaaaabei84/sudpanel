package com.sudpanel.walkthrough;

import java.util.UUID;
import java.io.IOException;
import com.sudpanel.web.LocalDeviceAccess;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.*;
import org.springframework.core.io.FileSystemResource;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/logcat/actions")
public class UiActionController {
    public record DeviceRequest(String device){}
    private final UiActionService actions;
    public UiActionController(UiActionService actions){this.actions=actions;}
    private void local(HttpServletRequest req){
        LocalDeviceAccess.require(req);
    }
    @PostMapping("/inspect") public Object inspect(@RequestBody DeviceRequest data,HttpServletRequest req){
        local(req);return actions.inspect(data.device());
    }
    @PostMapping public Object execute(@RequestBody UiActionService.Action input,HttpServletRequest req)throws IOException {
        local(req);return actions.execute(input);
    }
    @GetMapping("/{id}") public Object state(@PathVariable UUID id,HttpServletRequest req)throws IOException {
        local(req);return actions.get(id);
    }
    @GetMapping("/{id}/files/{file}") public ResponseEntity<FileSystemResource> file(@PathVariable UUID id,@PathVariable String file,HttpServletRequest req){
        local(req);
        return ResponseEntity.ok().header("Cache-Control","no-store").header("X-Content-Type-Options","nosniff")
                .header("Content-Disposition","attachment; filename=\""+actions.file(id,file).getFileName()+"\"")
                .contentType(MediaType.APPLICATION_OCTET_STREAM).body(new FileSystemResource(actions.file(id,file)));
    }
}
