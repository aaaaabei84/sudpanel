package com.sudpanel.visibility;

import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/** 显隐任务持有手机期间阻止其他页面发起写操作，允许查询和本任务的停止/恢复。 */
@Component @Order(2)
public class VisibilityWebGuard extends OncePerRequestFilter {
    private final VisibilityService service;
    public VisibilityWebGuard(VisibilityService service){this.service=service;}
    @Override protected void doFilterInternal(HttpServletRequest request,HttpServletResponse response,FilterChain chain)throws ServletException,IOException {
        boolean write=!java.util.Set.of("GET","HEAD","OPTIONS").contains(request.getMethod());
        if(write&&service.hasExecutionOwner()&&!request.getRequestURI().startsWith("/api/visibility/")){
            response.setStatus(409);response.setContentType("application/json;charset=UTF-8");response.getWriter().write("{\"message\":\"UI 显隐正在操作手机或恢复配置，请等待收尾后再操作其他模块\"}");return;
        }
        chain.doFilter(request,response);
    }
}
