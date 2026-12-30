package com.sudpanel.demo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.config.AppProperties;
import jakarta.annotation.PreDestroy;
import java.io.IOException;
import java.nio.file.*;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.*;
import org.springframework.stereotype.Service;

@Service
public class AndroidDemoRuns {
    private final AppProperties props;
    private final ObjectMapper json;
    private final MaintenanceActivity activity;
    private final Path output;
    private volatile Process worker;
    private String current;
    private boolean stopping;

    public AndroidDemoRuns(AppProperties props, ObjectMapper json, MaintenanceActivity activity) {
        this.props = props;
        this.json = json;
        this.activity = activity;
        output = Path.of(props.dbPath()).toAbsolutePath().getParent().resolve("android-demo-runs");
    }

    public boolean busy() {
        Process process = worker;
        return process != null && process.isAlive();
    }

    public synchronized String start(String suite, String serial) throws IOException {
        return start(suite, serial, List.of());
    }

    public synchronized String retry(String original,String serial) throws IOException {
        Map<String,Object> previous = status(original);
        if (Boolean.TRUE.equals(previous.get("running"))) throw new IllegalStateException("请等待原任务结束");
        if (!(previous.get("report") instanceof JsonNode report)) throw new IllegalStateException("原任务没有报告");
        if ("sud-wallet".equals(previous.get("suite"))) throw new IllegalStateException("虚拟支付会变更余额，请核对上轮流水后再发起新专项");
        Set<String> groups = new LinkedHashSet<>();
        for (JsonNode row : report.path("results")) {
            if (Set.of("FAIL", "BLOCKED", "PENDING").contains(row.path("status").asText())
                    && !"virtual-pay".equals(row.path("group").asText())) {
                String group=row.path("group").asText();
                if (!group.matches("[A-Za-z0-9][A-Za-z0-9-]{0,63}")) throw new IllegalArgumentException("报告分组无效");
                groups.add(group);
            }
        }
        if (groups.isEmpty()) throw new IllegalStateException("没有需要重跑的分组");
        return start((String)previous.get("suite"),serial,List.copyOf(groups));
    }

    private String start(String suite,String serial,List<String> groups) throws IOException {
        boolean wireless = serial != null && (serial.matches("[A-Za-z0-9._-]+(?: \\(\\d+\\))?\\._adb-tls-connect\\._tcp\\.?")
                || serial.matches("(?:[A-Za-z0-9.-]+|\\[[A-Fa-f0-9:%_.-]+\\]):[0-9]{1,5}"));
        if (!Set.of("runtime","sud","sud-api","sud-ads","sud-wallet").contains(Objects.toString(suite,"")) || serial == null
                || serial.length() > 180 || (!wireless && !serial.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")))
            throw new IllegalArgumentException("请选择测试套件及设备");
        if (busy() || activity.busy()) throw new IllegalStateException("设备测试任务正在运行");
        if ("disabled".equalsIgnoreCase(props.adbPath())) throw new IllegalStateException("请先配置 SUDPANEL_ADB_PATH");
        Path module = Path.of(System.getProperty("sudpanel.demo-dir","tools/android-demo")).toAbsolutePath();
        if (!Files.isRegularFile(module.resolve("platform_run.py"))) throw new IllegalStateException("未找到 Android Demo 执行器");
        Path python = List.of("/opt/homebrew/bin/python3","/usr/local/bin/python3","/usr/bin/python3")
                .stream().map(Path::of).filter(Files::isExecutable).findFirst()
                .orElseThrow(() -> new IllegalStateException("缺少 Python 3"));
        String id = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")) + "-" + UUID.randomUUID();
        Path dir = output.resolve(id);
        Files.createDirectories(dir);
        ProcessBuilder b = new ProcessBuilder(python.toString(), "-u", module.resolve("platform_run.py").toString(), suite,
                "--serial",serial,"--output",dir.toString());
        if (!"runtime".equals(suite)) b.command().addAll(List.of("--entry","SUD C# API Test"));
        if (wireless) b.command().add("--wireless");
        for(String group:groups) { b.command().add("--group"); b.command().add(group); }
        b.environment().put("ANDROID_ADB",props.adbPath());
        b.environment().put("PYTHONDONTWRITEBYTECODE","1");
        b.redirectErrorStream(true).redirectOutput(dir.resolve("worker.log").toFile());
        Files.writeString(dir.resolve("suite"),suite, StandardOpenOption.CREATE_NEW);
        worker = b.start();
        current = id;
        stopping = false;
        return id;
    }

    public synchronized void stop(String id) {
        if (!Objects.equals(current,id)) throw new IllegalStateException("任务已更换");
        if (busy()) {
            stopping = true;
            worker.destroy();
        }
    }

    @PreDestroy
    public synchronized void shutdown() {
        if (busy()) worker.destroy();
    }

    private Path runDirectory(String id) {
        if (id == null || !id.matches("[0-9]{8}-[0-9]{6}-[a-f0-9-]{36}"))
            throw new IllegalArgumentException("任务编号无效");
        return output.resolve(id);
    }

    public synchronized void delete(String id) throws IOException {
        Path dir = runDirectory(id);
        if (Objects.equals(current, id) && busy())
            throw new IllegalStateException("任务正在执行，结束后可删除");
        if (Files.isSymbolicLink(output)) throw new IOException("运行目录无效");
        Path removed = output.resolve(".deleting");
        if (Files.isSymbolicLink(removed)) throw new IOException("清理目录无效");
        Path staged = removed.resolve(id);
        if (Files.exists(dir, LinkOption.NOFOLLOW_LINKS)) {
            if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)
                    || !Files.isRegularFile(dir.resolve("suite"), LinkOption.NOFOLLOW_LINKS))
                throw new IllegalArgumentException("运行记录无效");
            Files.createDirectories(removed);
            Files.move(dir, staged, StandardCopyOption.ATOMIC_MOVE);
        }
        // 先整体移出历史目录，重试按同一编号清理剩余文件。
        org.springframework.util.FileSystemUtils.deleteRecursively(staged);
    }

    public synchronized Map<String,Object> status(String id) throws IOException {
        Path dir = runDirectory(id);
        if (!Files.isRegularFile(dir.resolve("suite"))) throw new IllegalArgumentException("任务不存在");
        boolean running = Objects.equals(current,id) && busy();
        Map<String,Object> data = new LinkedHashMap<>();
        data.put("id",id);
        data.put("suite",Files.readString(dir.resolve("suite")));
        data.put("running",running);
        data.put("directory",dir.toString());
        try (var children = Files.list(dir)) {
            var path = children.filter(Files::isDirectory).map(d->d.resolve("report.json"))
                    .filter(Files::isRegularFile).findFirst();
            if (path.isPresent()) {
                JsonNode report = json.readTree(path.get().toFile());
                data.put("report",report);
                data.put("directory",path.get().getParent().toString());
            }
        }
        JsonNode report = (JsonNode) data.get("report");
        String state = "中断";
        if (running) state = stopping ? "停止中" : "运行中";
        else if (report != null && report.has("finished"))
            state = report.path("interrupted").asBoolean() ? "已停止" : "已结束";
        data.put("state", state);
        return data;
    }

    public synchronized List<Map<String,String>> history() throws IOException {
        if (!Files.isDirectory(output)) return List.of();
        try (var entries = Files.list(output)) {
            var dirs = entries.filter(p -> Files.isRegularFile(p.resolve("suite")))
                    .sorted(Comparator.reverseOrder()).limit(100).toList();
            List<Map<String,String>> history = new ArrayList<>();
            for (var p : dirs) history.add(Map.of("id", p.getFileName().toString(), "suite", Files.readString(p.resolve("suite"))));
            return history;
        }
    }

    public synchronized Map<String,Object> latest() throws IOException {
        if (current != null && busy()) return status(current);
        if (!Files.isDirectory(output)) return Map.of();
        try (var entries=Files.list(output)) {
            var last=entries.filter(p->Files.isRegularFile(p.resolve("suite"))).map(p->p.getFileName().toString())
                    .max(String::compareTo);
            return last.isPresent() ? status(last.get()) : Map.of();
        }
    }
}
