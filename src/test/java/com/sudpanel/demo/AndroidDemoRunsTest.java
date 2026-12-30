package com.sudpanel.demo;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.config.AppProperties;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import java.nio.file.Path;
import java.nio.file.Files;
import org.springframework.test.util.ReflectionTestUtils;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class AndroidDemoRunsTest {
    @TempDir Path dir;
    @Test void rejectUnknownSuiteSerialAndReportPath() {
        var props=mock(AppProperties.class);
        when(props.dbPath()).thenReturn(dir.resolve("local.db").toString());
        var service=new AndroidDemoRuns(props,new ObjectMapper(),mock(MaintenanceActivity.class));
        assertThrows(IllegalArgumentException.class,()->service.start("../sud","abc"));
        assertThrows(IllegalArgumentException.class,()->service.start("sud","--serial x"));
        assertThrows(IllegalArgumentException.class,()->service.status("../../secret"));
        assertFalse(service.busy());
    }
    @Test void persistedReportsCannotInjectRetryArguments() throws Exception {
        var props=mock(AppProperties.class);
        when(props.dbPath()).thenReturn(dir.resolve("local.db").toString());
        var service=new AndroidDemoRuns(props,new ObjectMapper(),mock(MaintenanceActivity.class));
        var id="20261130-123456-"+java.util.UUID.randomUUID();
        var run=dir.resolve("android-demo-runs").resolve(id);
        java.nio.file.Files.createDirectories(run.resolve("output"));
        java.nio.file.Files.writeString(run.resolve("suite"),"runtime");
        java.nio.file.Files.writeString(run.resolve("output/report.json"),
                "{\"results\":[{\"status\":\"FAIL\",\"group\":\"--output\"}]}");
        assertThrows(IllegalArgumentException.class,()->service.retry(id,"abc"));
        assertFalse(service.busy());
    }
    @Test void walletRunCannotBeRetriedImplicitly() throws Exception {
        var props=mock(AppProperties.class);
        when(props.dbPath()).thenReturn(dir.resolve("local.db").toString());
        var service=new AndroidDemoRuns(props,new ObjectMapper(),mock(MaintenanceActivity.class));
        var id="20261201-000000-"+java.util.UUID.randomUUID();
        var run=dir.resolve("android-demo-runs").resolve(id);
        java.nio.file.Files.createDirectories(run.resolve("output"));
        java.nio.file.Files.writeString(run.resolve("suite"),"sud-wallet");
        java.nio.file.Files.writeString(run.resolve("output/report.json"),
                "{\"results\":[{\"status\":\"FAIL\",\"group\":\"virtual-pay\"}]}");
        assertThrows(IllegalStateException.class,()->service.retry(id,"abc"));
    }

    @Test void deletesOnlySelectedHistoryAndPreservesActiveRun() throws Exception {
        var props = mock(AppProperties.class);
        when(props.dbPath()).thenReturn(dir.resolve("local.db").toString());
        var service = new AndroidDemoRuns(props, new ObjectMapper(), mock(MaintenanceActivity.class));
        var oldId = "20261201-000000-" + java.util.UUID.randomUUID();
        var activeId = "20261202-000000-" + java.util.UUID.randomUUID();
        var root = dir.resolve("android-demo-runs");
        for (String id : java.util.List.of(oldId, activeId)) {
            Files.createDirectories(root.resolve(id).resolve("evidence"));
            Files.writeString(root.resolve(id).resolve("suite"), "runtime");
        }
        var external = Files.writeString(dir.resolve("keep.txt"), "keep");
        Files.createSymbolicLink(root.resolve(oldId).resolve("evidence/link"), external);
        var process = mock(Process.class);
        when(process.isAlive()).thenReturn(true);
        ReflectionTestUtils.setField(service, "worker", process);
        ReflectionTestUtils.setField(service, "current", activeId);
        assertThrows(IllegalStateException.class, () -> service.delete(activeId));
        assertThrows(IllegalArgumentException.class, () -> service.delete("../keep.txt"));
        service.delete(oldId);
        service.delete(oldId);
        assertFalse(Files.exists(root.resolve(oldId)));
        assertFalse(Files.exists(root.resolve(".deleting").resolve(oldId)));
        assertEquals("keep", Files.readString(external));
        assertEquals(1, service.history().size());
        assertEquals(activeId, service.latest().get("id"));
        when(process.isAlive()).thenReturn(false);
        service.delete(activeId);
        assertTrue(service.history().isEmpty());
        assertTrue(service.latest().isEmpty());
    }

    @Test void occupiedDeviceNeverStartsWorker() {
        var props=mock(AppProperties.class);
        when(props.dbPath()).thenReturn(dir.resolve("local.db").toString());
        var activity=mock(MaintenanceActivity.class);
        when(activity.busy()).thenReturn(true);
        var service=new AndroidDemoRuns(props,new ObjectMapper(),activity);
        assertThrows(IllegalStateException.class,()->service.start("runtime","vivo"));
        for (String suite : java.util.List.of("sud-ads", "sud-api", "runtime"))
            assertThrows(IllegalStateException.class, () -> service.start(suite, "adb-unit (2)._adb-tls-connect._tcp"));
        assertFalse(service.busy());
    }
}
