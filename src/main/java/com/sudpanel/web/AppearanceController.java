package com.sudpanel.web;

import com.sudpanel.config.AppearanceSettingsService;
import jakarta.servlet.http.HttpServletRequest;
import java.net.InetAddress;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

/** 全局外观由本机管理；访问判断只使用真实连接地址。 */
@RestController
@RequestMapping("/api/appearance")
public class AppearanceController {
    private final AppearanceSettingsService service;

    public AppearanceController(AppearanceSettingsService service) {
        this.service = service;
    }

    @GetMapping
    public AppearanceSettingsService.Snapshot read(HttpServletRequest request) {
        requireLocal(request);
        return service.read();
    }

    @PutMapping
    public AppearanceSettingsService.Snapshot save(@RequestBody String payload, HttpServletRequest request) {
        requireLocal(request);
        return service.save(payload);
    }

    @GetMapping("/background")
    public ResponseEntity<byte[]> background(@RequestParam String sha256, HttpServletRequest request) {
        requireLocal(request);
        var image = service.background(sha256);
        return ResponseEntity.ok().contentType(MediaType.parseMediaType(image.contentType()))
                .contentLength(image.data().length).header("X-Content-Type-Options", "nosniff")
                .header(HttpHeaders.CACHE_CONTROL, "private, max-age=3600, immutable").body(image.data());
    }

    private static void requireLocal(HttpServletRequest request) {
        String address = request.getRemoteAddr();
        // 仅解析数字 IP；不解析主机名，不信任 Forwarded / X-Forwarded-For。
        boolean numeric = address != null && (address.matches("[0-9]{1,3}(?:\\.[0-9]{1,3}){3}")
                || address.contains(":") && address.matches("[0-9a-fA-F:.]+"));
        if (numeric) try {
            if (InetAddress.getByName(address).isLoopbackAddress()) return;
        } catch (Exception ignored) {
            // 无效地址与非回环地址使用相同拒绝结果。
        }
        throw new ResponseStatusException(HttpStatus.FORBIDDEN, "外观设置仅允许本机访问");
    }
}
