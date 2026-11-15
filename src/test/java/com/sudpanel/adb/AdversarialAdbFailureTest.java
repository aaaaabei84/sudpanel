package com.sudpanel.adb;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import com.sudpanel.config.AppProperties;
import java.nio.file.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
class AdversarialAdbFailureTest {
    @TempDir Path dir;
    @Test void nonzeroTapClearAndPartialLogReadMustFail() throws Exception {
        Path executable=dir.resolve("fake-adb");Files.writeString(executable,"#!/bin/sh\necho old_event\nexit 1\n");executable.toFile().setExecutable(true);
        var props=mock(AppProperties.class);when(props.adbPath()).thenReturn(executable.toString());var adb=new AdbClient(props);
        assertThatThrownBy(()->adb.tap("fixture",1,2)).hasMessageContaining("点击失败");
        assertThatThrownBy(()->adb.logcatClear("fixture")).hasMessageContaining("清空设备日志失败");
        assertThatThrownBy(()->adb.logcatDump("fixture")).hasMessageContaining("读取设备日志失败");
        assertThatThrownBy(()->adb.logcatTail("fixture",2000,"11-02 00:00:00.000 old_event")).hasMessageContaining("读取设备日志失败");
    }
}
