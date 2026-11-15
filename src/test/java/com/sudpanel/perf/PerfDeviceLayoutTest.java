package com.sudpanel.perf;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * 设备布局解析（模型 / 尺寸 / 旋转）。
 *
 * <p>为什么要有这组用例：布局解析失败会让 `coordinateLayoutValid` 返回 false，
 * 所有"对局内按钮"（结束游戏、退出游戏等）坐标被静默跳过，性能圈只能靠
 * `recoverToList` 盲试回列表 —— 现场表现为"卡 100 多秒才回到大厅"。
 *
 * <p>2026-11-03 真机（Android 14+）实测：`dumpsys input` 不再输出 `SurfaceOrientation`，
 * 改为 `Viewport INTERNAL: displayId=0, ..., orientation=0, ...`（**没有花括号**）。
 */
class PerfDeviceLayoutTest {

    /** Android 14+ 真机样例（已脱敏：model 保留形态，uniqueId 换成假值）。 */
    private static final String ANDROID14 = """
            V2509A
            Physical size: 1216x2640
            ...
            EnableForInactiveViewport: false
            Viewport INTERNAL: displayId=0, uniqueId=local:0000000000000000, port=0, orientation=0, logicalFrame=[0, 0, 1216, 2640], physicalFrame=[0, 0, 1216, 2640], deviceSize=[1216, 2640], isActive=true
            """;

    /** 旧版格式：SurfaceOrientation 仍在。 */
    private static final String LEGACY = """
            V2509A
            Physical size: 1216x2640
            4: SurfaceOrientation: 1
            """;

    @Test
    @DisplayName("Android 14+：从 Viewport INTERNAL 读出旋转，布局可认可")
    void parsesRotationFromViewportWithoutBraces() {
        var layout = PerfDeviceLayout.parse(ANDROID14);
        assertThat(layout.model()).isEqualTo("V2509A");
        assertThat(layout.width()).isEqualTo(1216);
        assertThat(layout.height()).isEqualTo(2640);
        assertThat(layout.rotation()).isZero();
        assertThat(layout.known()).as("三项齐全才算已知，否则坐标会被静默跳过").isTrue();
    }

    @Test
    @DisplayName("旧版：SurfaceOrientation 仍能读出")
    void parsesLegacySurfaceOrientation() {
        var layout = PerfDeviceLayout.parse(LEGACY);
        assertThat(layout.rotation()).isEqualTo(1);
        assertThat(layout.known()).isTrue();
    }

    @Test
    @DisplayName("没有旋转信息：known()=false（宁可判未知，也不能用错坐标）")
    void missingRotationIsUnknown() {
        var layout = PerfDeviceLayout.parse("V2509A\nPhysical size: 1216x2640\n");
        assertThat(layout.rotation()).isNull();
        assertThat(layout.known()).isFalse();
    }

    @Test
    @DisplayName("Override size 覆盖 Physical（设备改过显示大小）")
    void overrideSizeWins() {
        var layout = PerfDeviceLayout.parse("""
                V2509A
                Physical size: 1216x2640
                Override size: 1080x2340
                Viewport INTERNAL: displayId=0, port=0, orientation=1
                """);
        assertThat(layout.width()).isEqualTo(1080);
        assertThat(layout.height()).isEqualTo(2340);
        assertThat(layout.rotation()).isEqualTo(1);
        assertThat(layout.known()).isTrue();
    }

    @Test
    @DisplayName("mRotation=ROTATION_n 作为最后兜底")
    void fallsBackToWindowRotation() {
        var layout = PerfDeviceLayout.parse("V2509A\nPhysical size: 1216x2640\nmRotation=ROTATION_2\n");
        assertThat(layout.rotation()).isEqualTo(2);
        assertThat(layout.known()).isTrue();
    }
}
