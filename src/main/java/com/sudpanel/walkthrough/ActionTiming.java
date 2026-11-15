package com.sudpanel.walkthrough;

import com.sudpanel.api.SafeRegex;
import java.math.BigDecimal;
import java.util.*;
import java.util.regex.Pattern;

public final class ActionTiming {
    private ActionTiming() {}
    public record Rule(String keyword,String regex,int expected,int beforeMs,int windowMs,int lateMs) {
        void validate(){
            if(keyword==null || keyword.isBlank() || keyword.length()>256 || expected<1 || expected>200
                    || beforeMs<0 || beforeMs>5000 || windowMs<1 || windowMs>30000 || lateMs<0 || lateMs>10000)
                throw new IllegalArgumentException("日志规则无效：窗口1～30000ms、前窗最多5秒、迟到观察最多10秒，期望1～200次");
            if(regex!=null && !regex.isBlank())SafeRegex.validate(regex);
        }
    }
    public record Finding(String state,int early,int onTime,int late,List<Long> offsetsUs,String note) {}
    static Finding unknown(String why){return new Finding("UNKNOWN",0,0,0,List.of(),why);}
    private static final Pattern LINE=Pattern.compile("^\\s*(\\d+\\.\\d+)\\s+(\\d+)\\s+\\d+\\s+[VDIWEFAS]\\s+.*$");

    static Finding judge(Rule rule,String lines,long actionUs,int pid) {
        int early=0,inside=0,late=0; List<Long> offsets=new ArrayList<>();
        long budget=SafeRegex.judgementDeadline();
        for(String line:lines.lines().toList()){
            var m=LINE.matcher(line);
            if(!m.matches())return unknown("无法解析日志时间");
            if(!Integer.toString(pid).equals(m.group(2)) || !line.contains(rule.keyword()))continue;
            long offset=new BigDecimal(m.group(1)).movePointRight(6).longValue()-actionUs;
            if(offset < -1000L*rule.beforeMs() || offset > 1000L*(rule.windowMs()+rule.lateMs()))continue;
            if(rule.regex()!=null && !rule.regex().isBlank()){
                var match=SafeRegex.find(rule.regex(),line,budget);
                if(match.error()!=null)return unknown(match.error());
                if(!match.matched())continue;
            }
            if(offsets.size()<200)offsets.add(offset);
            if(offset<0)early++;else if(offset<=1000L*rule.windowMs())inside++;else late++;
        }
        String state;
        if(early>0)state="EARLY";
        else if(late>0)state="LATE";
        else if(inside==0)state="MISSING";
        else if(inside!=rule.expected())state="COUNT_MISMATCH";
        else state="PASS";
        return new Finding(state,early,inside,late,offsets,"");
    }
}
