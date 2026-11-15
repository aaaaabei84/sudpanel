package com.sudpanel.web;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.Collections;
import java.util.Enumeration;
import java.util.Locale;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/** 入口始终取当前内容；升级、回退时不能复用引用已移除哈希资源的旧 HTML。 */
@Component
@Order(5)
public class UiEntryCacheFilter extends OncePerRequestFilter {
    @Override protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                               FilterChain chain) throws ServletException, IOException {
        if (!(request.getRequestURI().equals("/") || request.getRequestURI().equals("/index.html"))) {
            chain.doFilter(request, response);
            return;
        }
        response.setHeader("Cache-Control", "no-store, max-age=0");
        chain.doFilter(new HttpServletRequestWrapper(request) {
            private boolean conditional(String name) {
                String key = name.toLowerCase(Locale.ROOT);
                return key.equals("if-modified-since") || key.equals("if-none-match");
            }
            @Override public String getHeader(String name) { return conditional(name) ? null : super.getHeader(name); }
            @Override public long getDateHeader(String name) { return conditional(name) ? -1 : super.getDateHeader(name); }
            @Override public Enumeration<String> getHeaders(String name) {
                return conditional(name) ? Collections.emptyEnumeration() : super.getHeaders(name);
            }
        }, response);
    }
}
