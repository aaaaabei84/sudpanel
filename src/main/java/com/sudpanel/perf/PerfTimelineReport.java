package com.sudpanel.perf;

import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.*;
import com.fasterxml.jackson.databind.*;
import org.springframework.web.util.HtmlUtils;

/** 导出与界面使用同一份原始时间分桶。空段断线，单位及取证区间随报告携带。 */
final class PerfTimelineReport {
    private PerfTimelineReport(){}
    private static final DateTimeFormatter TIME=DateTimeFormatter.ofPattern("MM-dd HH:mm:ss").withZone(ZoneId.systemDefault());
    private static String time(long ms){return TIME.format(Instant.ofEpochMilli(ms));}
    private static String esc(String s){return HtmlUtils.htmlEscape(s);}
    static String threads(List<JsonNode> proofs,String pkg){
        if(proofs.isEmpty())return "";
        StringBuilder out=new StringBuilder("<div class='card'><h2>CPU 超限线程取证</h2>");
        for(var p:proofs){
            out.append("<p>超限开始 ").append(time(p.path("highSince").asLong()))
                    .append(" · 取证 ").append(time(p.path("captureFrom").asLong())).append(" 至 ").append(time(p.path("captureUntil").asLong()))
                    .append(" · ").append(esc(p.path("phase").asText())).append(" · ").append(esc(p.path("status").asText())).append("</p>");
            if(!p.path("notice").asText().isBlank())out.append("<p>").append(esc(p.path("notice").asText())).append("</p>");
            if(!p.path("top").isEmpty()){
                out.append("<table><thead><tr><th>线程</th><th>TID</th><th>占进程 CPU 用量</th></tr></thead><tbody>");
                for(var row:p.path("top")){
                    String name=row.path("name").asText();
                    if(pkg!=null&&!pkg.isBlank())name=name.replace(pkg,"应用");
                    out.append("<tr><td>").append(esc(name)).append("</td><td>").append(row.path("tid").asLong())
                       .append("</td><td>").append(row.path("processSharePct").isNumber()?String.format(Locale.ROOT,"%.1f%%",row.path("processSharePct").asDouble()):"未知").append("</td></tr>");
                }
                out.append("</tbody></table>");
            }
        }
        return out.append("</div>").toString();
    }
    private static double value(Map<String,Object> row,String key,double unit){
        Object n=row.get(key);return n instanceof Number v?v.doubleValue()/unit:Double.NaN;
    }
    private static String chart(List<Map<String,Object>> points,String key,String title,double unit,List<Long> breaks) {
        double peak=0;
        for(var r:points){double n=value(r,key+"_peak",unit);if(Double.isFinite(n))peak=Math.max(peak,n);}
        long first=((Number)points.getFirst().get("t")).longValue(),last=((Number)points.getLast().get("t")).longValue();
        var svg=new StringBuilder("<h3>").append(title).append("</h3><svg viewBox='0 0 900 125' role='img' width='100%'>");
        for(String series:List.of(key,key+"_peak")){
            var path=new StringBuilder();long previous=Long.MIN_VALUE;int boundary=0;
            for(var r:points){
                long t=((Number)r.get("t")).longValue();boolean cut=false;
                while(boundary<breaks.size() && breaks.get(boundary)<t+60000){if(breaks.get(boundary)>=previous)cut=true;boundary++;}
                double n=value(r,series,unit);if(!Double.isFinite(n)){previous=Long.MIN_VALUE;continue;}
                double x=8+884.0*(t-first)/Math.max(1,last-first),y=100-90*n/Math.max(1,peak);
                path.append(previous==Long.MIN_VALUE||t-previous>60000||cut?" M":" L").append(String.format(Locale.ROOT,"%.2f %.2f",x,y));
                if(points.size()<3)svg.append(String.format(Locale.ROOT,"<circle cx='%.2f' cy='%.2f' r='3' fill='#2563eb'/>",x,y));
                previous=t;
            }
            svg.append("<path fill='none' stroke='").append(series.equals(key)?"#2563eb":"#e46923").append("' d='").append(path).append("'/>");
        }
        return svg.append("<text x='6' y='120'>").append(time(first)).append("</text><text x='890' y='120' text-anchor='end'>").append(time(last)).append("</text></svg><p>蓝线均值，橙线峰值 · 最高 ").append(String.format(Locale.ROOT,"%.1f",peak)).append("</p>").toString();
    }

    @SuppressWarnings("unchecked")
    static String render(Map<String,Object> data){
        var rows=(List<Map<String,Object>>)data.get("points");
        var events=(List<Map<String,Object>>)data.get("events");
        var gaps=new ArrayList<Long>();var proofs=new ArrayList<JsonNode>();var json=new ObjectMapper();
        for(var e:events){
            if(Set.of("GAP","BREAK","END").contains(e.get("kind")))gaps.add(((Number)e.get("t")).longValue());
            if("HOT_CPU".equals(e.get("kind")))try{proofs.add(json.readTree(e.get("detail").toString()));}
                catch(java.io.IOException invalid){throw new IllegalStateException("线程取证记录不可读",invalid);}
        }
        var out=new StringBuilder("<div class='card'><h2>整场性能曲线</h2>");
        if(rows.isEmpty())out.append("<p>没有真实时间采样。</p>");
        else out.append(chart(rows,"cpu","CPU 整机占比（%）",1,gaps)).append(chart(rows,"pss","PSS 内存（MiB）",1024,gaps));
        return out.append("</div>").append(threads(proofs,null)).toString();
    }
}
