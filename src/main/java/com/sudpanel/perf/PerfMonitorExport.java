package com.sudpanel.perf;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.zip.*;

/** 导出完整采样快照；不以实时图窗或历史当前页替代完整记录。 */
public final class PerfMonitorExport {
    private static final ObjectMapper JSON=new ObjectMapper();
    private static final DateTimeFormatter LOCAL=DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss.SSSXXX").withZone(ZoneId.systemDefault());
    private PerfMonitorExport(){}
    public static byte[] csv(PerfMonitorRecords.Archive archive){try{var out=new ByteArrayOutputStream();writeCsv(archive,out);return out.toByteArray();}catch(IOException e){throw new IllegalStateException("监测CSV导出失败",e);}}
    public static byte[] zip(PerfMonitorRecords.Archive archive,Object metadata){
        try{var out=new ByteArrayOutputStream();try(var zip=new ZipOutputStream(out,StandardCharsets.UTF_8)){
            zip.putNextEntry(new ZipEntry("samples.csv"));writeCsv(archive,zip);zip.closeEntry();
            zip.putNextEntry(new ZipEntry("metadata.json"));Map<String,Object> meta=new LinkedHashMap<>();meta.put("record",metadata);meta.put("threadEvidence",archive.threadEvidence());meta.put("sessionId",archive.sessionId());meta.put("device",archive.device());meta.put("packageName",archive.packageName());meta.put("startedAt",archive.startedAt());meta.put("endedAt",archive.endedAt());meta.put("durationMs",archive.durationMs());meta.put("sampleCount",archive.samples().size());meta.put("sampleIntervalMs",archive.sampleIntervalMs());meta.put("exportedAt",Instant.now().toString());meta.put("localTimeZone",ZoneId.systemDefault().getId());zip.write(JSON.writerWithDefaultPrettyPrinter().writeValueAsBytes(meta));zip.closeEntry();
            zip.putNextEntry(new ZipEntry("README.txt"));zip.write(("实时监测完整结果\n采样包含导出开始时已有的全部点，不限于300点图窗或当前历史页。\n空值表示未取得该指标，不能当成0。内存单位KiB；整机CPU=单核口径CPU/当时在线核数。\n设备断连、应用重启、暂停续采造成时间缺口，不能补造数据或连成连续采样。\nquality_json保留采集耗时、进程身份与指标来源。\nmetadata.json包含设备和应用标识，向外分享前请核对。\n").getBytes(StandardCharsets.UTF_8));zip.closeEntry();
        }return out.toByteArray();}catch(IOException e){throw new IllegalStateException("监测结果包导出失败",e);}
    }
    private static void writeCsv(PerfMonitorRecords.Archive a,OutputStream out)throws IOException{
        var w=new BufferedWriter(new OutputStreamWriter(out,StandardCharsets.UTF_8));w.write('\ufeff');
        w.write("序号,时间UTC,本地时间,经过毫秒,实际间隔毫秒,PID,进程启动标识,CPU单核口径百分比,CPU整机口径百分比,在线核数,PSS_KiB,RSS_KiB,Java堆_KiB,Native堆_KiB,图形_KiB,代码资源_KiB,私有其它_KiB,系统_KiB,采集耗时毫秒,quality_json\r\n");
        long expected=1;
        for(var entry:a.samples()){
            if(entry.index()!=expected++)throw new IllegalStateException("监测采样序号不连续，未输出不完整记录");
            var s=Objects.requireNonNull(entry.sample());var q=s.quality();Double sys=s.cpuPercent()!=null&&s.cpuCores()!=null&&s.cpuCores()>0?s.cpuPercent()/s.cpuCores():null;
            Object[] cells={entry.index(),Instant.ofEpochMilli(s.tsMillis()).toString(),LOCAL.format(Instant.ofEpochMilli(s.tsMillis())),q==null?null:q.offsetMs(),q==null?null:q.intervalMs(),q==null?null:q.pid(),q==null?null:q.processStartTicks(),s.cpuPercent(),sys,s.cpuCores(),s.pssKb(),s.rssKb(),s.javaHeapKb(),s.nativeHeapKb(),s.graphicsKb(),s.codeKb(),s.privateOtherKb(),s.systemKb(),q==null?null:q.durationMs(),q==null?null:JSON.writeValueAsString(q)};
            for(int i=0;i<cells.length;i++){if(i>0)w.write(',');Object cell=cells[i];if(cell==null||cell instanceof Double d&&!Double.isFinite(d))continue;w.write('"');w.write(cell.toString().replace("\"","\"\""));w.write('"');}w.write("\r\n");
        }
        w.flush();
    }
}
