package com.sudpanel.web;

import jakarta.servlet.http.HttpServletRequest;
import java.net.InetAddress;
import java.net.URI;
import java.util.Objects;
import java.util.Set;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/** 手机操作和原始设备证据只向回环主机开放。浏览器写请求还必须同源。 */
public final class LocalDeviceAccess {
    private LocalDeviceAccess() {}
    private static final Set<String> HOSTS = Set.of("127.0.0.1", "localhost", "::1", "[::1]");

    public static void require(HttpServletRequest request) {
        String address = request.getRemoteAddr();
        boolean numeric = address != null && (address.matches("[0-9]{1,3}(?:\\.[0-9]{1,3}){3}")
                || address.contains(":") && address.matches("[0-9a-fA-F:.]+"));
        boolean local = false;
        if (numeric) {
            try { local = InetAddress.getByName(address).isLoopbackAddress(); }
            catch (java.net.UnknownHostException ignored) { }
        }
        String host = request.getServerName();
        if (!local || host == null || !HOSTS.contains(host))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "设备操作与原始证据仅允许本机访问");
        if (Set.of("GET", "HEAD", "OPTIONS").contains(request.getMethod())) return;
        String origin = request.getHeader("Origin");
        if ("cross-site".equals(request.getHeader("Sec-Fetch-Site"))) throw crossOrigin();
        if (origin == null) return;
        try {
            URI uri = URI.create(origin);
            int port = uri.getPort() < 0 ? ("https".equals(uri.getScheme()) ? 443 : 80) : uri.getPort();
            if (!Objects.equals(uri.getScheme(), request.getScheme())
                    || !Objects.equals(uri.getHost(), host) || port != request.getServerPort()) throw crossOrigin();
        } catch (IllegalArgumentException invalid) { throw crossOrigin(); }
    }

    private static ResponseStatusException crossOrigin() {
        return new ResponseStatusException(HttpStatus.FORBIDDEN, "不允许跨站操作手机");
    }
}
