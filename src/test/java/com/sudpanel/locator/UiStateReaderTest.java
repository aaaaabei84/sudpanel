package com.sudpanel.locator;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * {@link UiStateReader} 的解析与三态语义。
 *
 * <p>样本 XML 按 uiautomator 真实 dump 的结构构造（属性名、属性顺序都可能变，所以用 DOM 解析）：
 * 一个带 checked 的开关、一个**缺 checked 属性**的开关、两个同文案但 id 不同的文本节点、
 * 一个"包含但不相等"的干扰文案（音效增强）。
 */
class UiStateReaderTest {

    private static final String XML = """
            <?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
            <hierarchy rotation="0">
              <node index="0" text="" resource-id="com.demo:id/title" class="android.widget.TextView"
                    checked="false" selected="false" enabled="true" clickable="false" bounds="[10,20][110,80]" />
              <node index="1" text="音效" resource-id="com.demo:id/sw_sound" class="android.widget.Switch"
                    checked="true" selected="false" enabled="true" clickable="true" bounds="[200,300][260,360]" />
              <node index="2" text="震动" resource-id="com.demo:id/sw_vibrate" class="android.widget.Switch"
                    enabled="true" clickable="true" bounds="[200,400][260,460]" />
              <node index="3" text="音效" resource-id="com.demo:id/label_sound" class="android.widget.TextView"
                    bounds="[10,300][190,360]" />
              <node index="4" text="音效增强" resource-id="com.demo:id/label_plus" class="android.widget.TextView"
                    bounds="[10,400][190,460]" />
            </hierarchy>
            """;

    private final UiStateReader reader = new UiStateReader();

    @Test
    @DisplayName("按 resource-id 读出 checked=true 与其它属性")
    void readsCheckedState() {
        var s = reader.read(XML, UiStateReader.Selector.byResourceId("com.demo:id/sw_sound"));
        assertThat(s.found()).isTrue();
        assertThat(s.checked()).isTrue();
        assertThat(s.enabled()).isTrue();
        assertThat(s.clickable()).isTrue();
        assertThat(s.text()).isEqualTo("音效");
        assertThat(s.className()).isEqualTo("android.widget.Switch");
    }

    @Test
    @DisplayName("★ 属性缺失返回 null，不能当成 false（否则会凭空判出「没勾上」）")
    void missingAttributeIsNullNotFalse() {
        var s = reader.read(XML, UiStateReader.Selector.byResourceId("com.demo:id/sw_vibrate"));
        assertThat(s.found()).isTrue();
        assertThat(s.checked()).as("该节点没有 checked 属性").isNull();
        assertThat(s.selected()).isNull();
        assertThat(s.enabled()).isTrue();
    }

    @Test
    @DisplayName("按文本精确匹配：命中「音效」两个节点，不命中「音效增强」")
    void textMatchIsExact() {
        List<UiStateReader.UiState> all = reader.readAll(XML, UiStateReader.Selector.byText("音效"));
        assertThat(all).hasSize(2);
        assertThat(all).extracting(UiStateReader.UiState::resourceId)
                .containsExactly("com.demo:id/sw_sound", "com.demo:id/label_sound");
    }

    @Test
    @DisplayName("多命中时 read 取第一条；readAll 保留顺序")
    void firstMatchWins() {
        var first = reader.read(XML, UiStateReader.Selector.byText("音效"));
        assertThat(first.resourceId()).isEqualTo("com.demo:id/sw_sound");
    }

    @Test
    @DisplayName("resource-id + text 同时给是 AND 关系")
    void selectorCombinesWithAnd() {
        var hit = reader.read(XML, UiStateReader.Selector.of("com.demo:id/sw_sound", "音效", null));
        assertThat(hit.found()).isTrue();
        var miss = reader.read(XML, UiStateReader.Selector.of("com.demo:id/sw_sound", "震动", null));
        assertThat(miss.found()).isFalse();
    }

    @Test
    @DisplayName("找不到控件：found=false 且其余字段全为 null")
    void notFoundIsExplicit() {
        var s = reader.read(XML, UiStateReader.Selector.byResourceId("com.demo:id/not_exist"));
        assertThat(s.found()).isFalse();
        assertThat(s.resourceId()).isNull();
        assertThat(s.checked()).isNull();
        assertThat(s.bounds()).isNull();
    }

    @Test
    @DisplayName("XML 截断/非法：返回空列表，不抛异常（采集中断是常见情况）")
    void brokenXmlDoesNotThrow() {
        assertThat(reader.readAll("<hierarchy><node text=\"a\"", UiStateReader.Selector.byText("a"))).isEmpty();
        assertThat(reader.read(null, UiStateReader.Selector.byText("a")).found()).isFalse();
        assertThat(reader.readAll(XML, UiStateReader.Selector.byText("")).isEmpty());
    }

    @Test
    @DisplayName("bounds 解析与中心点：点完再核时要用这个坐标")
    void boundsAndCenter() {
        var s = reader.read(XML, UiStateReader.Selector.byResourceId("com.demo:id/sw_sound"));
        assertThat(s.bounds()).containsExactly(200, 300, 260, 360);
        assertThat(s.center()).containsExactly(230, 330);
    }
}
