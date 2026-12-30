package com.sudpanel.walkthrough;

import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.util.Set;
import java.util.concurrent.locks.ReentrantReadWriteLock;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/** 短时控件操作与其它写请求互斥，已经启动的后台任务另由 MaintenanceActivity 核对。 */
@Component @Order(3)
public class UiActionGuard extends OncePerRequestFilter {
    private final ReentrantReadWriteLock gate=new ReentrantReadWriteLock();
    @org.springframework.beans.factory.annotation.Autowired
    private org.springframework.beans.factory.ObjectProvider<com.sudpanel.demo.AndroidDemoRuns> demos;
    protected void doFilterInternal(HttpServletRequest req,HttpServletResponse res,FilterChain chain)throws IOException,ServletException{
        String path=req.getRequestURI();
        if(!path.startsWith("/api/")||Set.of("GET","HEAD","OPTIONS").contains(req.getMethod())||path.endsWith("/stop")||path.endsWith("/cancel")){
            chain.doFilter(req,res);return;
        }
        var lock=(path.startsWith("/api/android-demo/runs")||path.startsWith("/api/logcat/actions")||path.startsWith("/api/visibility/calibration"))?gate.writeLock():gate.readLock();
        if(!lock.tryLock()){
            res.setStatus(409);res.setContentType("application/json;charset=UTF-8");
            res.getWriter().write("{\"message\":\"手机操作或其它写请求尚未收尾，请稍后重试\"}");return;
        }
        try{
            if(demos!=null && demos.getObject().busy()){res.sendError(409,"正在执行 Android Demo 自动化");return;}
            chain.doFilter(req,res);
        }finally{lock.unlock();}
    }
}
