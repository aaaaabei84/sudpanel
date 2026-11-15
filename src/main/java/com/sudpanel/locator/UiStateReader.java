package com.sudpanel.locator;

import java.io.StringReader;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.xml.parsers.DocumentBuilderFactory;

import org.springframework.stereotype.Component;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;
import org.xml.sax.InputSource;

/**
 * 读取控件**当前状态**（checked / selected / enabled / text / bounds / class）。
 *
 * <p>与 {@link UiLocator} 的分工：
 * <ul>
 *   <li>{@code UiLocator} 回答「控件在哪」—— 给点击用，只要坐标；</li>
 *   <li>本类回答「控件现在是什么状态」—— 给判定用，要属性值。</li>
 * </ul>
 * 这是「UI 状态判定层」的地基（2026-10-26 与领导对齐的方向：状态翻转 + UI 翻转双证据）。
 *
 * <p><b>为什么缺失要返回 null 而不是 false</b>：uiautomator 的 dump 里，控件的
 * {@code checked/selected/enabled} 属性**不一定存在**（没写 = 该控件不支持这个状态，
 * 或该属性被系统省略）。把它当 false 会凭空造出「没勾上」的结论 —— 这就是
 * 「缺失不填假值」原则在 UI 判定上的落点。判定方拿到 null 应报「状态未知」，不是「状态不符」。
 */
@Component
public class UiStateReader {

    /** 控件矩形 {@code [x1,y1][x2,y2]}；与 UiLocator 保持同一套解析口径。 */
    private static final Pattern BOUNDS = Pattern.compile("\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]");

    /**
     * 选择器：三个条件同时给就是 AND 关系，只给一个就按那一个匹配。
     *
     * <p>优先级建议：{@code resourceId} 最稳（跨机型不变）；{@code text} 次之（文案会改）；
     * {@code className} 最弱（一批控件共用一个类名）。三者都不用等于「匹配所有节点」，调用方不该这么用。
     */
    public record Selector(String resourceId, String text, String className) {

        public static Selector byResourceId(String resourceId) {
            return new Selector(resourceId, null, null);
        }

        public static Selector byText(String text) {
            return new Selector(null, text, null);
        }

        public static Selector of(String resourceId, String text, String className) {
            return new Selector(resourceId, text, className);
        }

        boolean matches(Element e) {
            if (resourceId != null && !resourceId.equals(e.getAttribute("resource-id"))) return false;
            if (text != null && !text.equals(e.getAttribute("text"))) return false;
            // className 用完全相等：子类（如 Button 继承 TextView）会被 dump 成自身类名，包含匹配容易误中
            return className == null || className.equals(e.getAttribute("class"));
        }

        boolean empty() {
            return (resourceId == null || resourceId.isBlank())
                    && (text == null || text.isBlank())
                    && (className == null || className.isBlank());
        }
    }

    /**
     * 一个控件的状态快照。
     *
     * @param found      是否找到了控件。false 时其余字段全为 null —— **「没找到」与「状态不符」是两件事**，
     *                   前者是定位问题（坐标/页面不对），后者是业务问题，报错文案必须能分开
     * @param checked    勾选态；null = 该控件没有这个属性
     * @param selected   选中态；null = 同上
     * @param enabled    可用态；null = 同上
     * @param clickable  可点击；null = 同上
     * @param bounds     {@code [x1,y1,x2,y2]}；null = bounds 缺失或格式不认识
     */
    public record UiState(boolean found, String resourceId, String className, String text,
                          Boolean checked, Boolean selected, Boolean enabled, Boolean clickable,
                          int[] bounds) {

        static UiState missing() {
            return new UiState(false, null, null, null, null, null, null, null, null);
        }

        /** 中心点坐标，给「点完再核」用；bounds 缺失时返回 null。 */
        public int[] center() {
            if (bounds == null) return null;
            return new int[]{(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2};
        }
    }

    /** 读第一个命中控件的状态；没命中返回 {@code found=false}（不抛异常，由调用方决定重试还是判失败）。 */
    public UiState read(String xml, Selector selector) {
        List<UiState> all = readAll(xml, selector);
        return all.isEmpty() ? UiState.missing() : all.get(0);
    }

    /**
     * 读全部命中控件的状态（列表场景：一行一个开关时，要逐行核对）。
     *
     * <p>XML 非法/为空返回空列表 —— 与「没找到」同语义，不向上抛：
     * 采集中断时 dump 可能截断，这属于常见情况，不该把整轮跑挂掉。
     */
    public List<UiState> readAll(String xml, Selector selector) {
        if (selector == null || selector.empty()) return List.of();
        try { return page(xml, null).stream().filter(s -> matches(s, selector)).toList(); }
        catch (IllegalArgumentException invalid) { return List.of(); }
    }

    public static boolean matches(UiState s, Selector selector) {
        return selector!=null && !selector.empty()
                && (selector.resourceId()==null || selector.resourceId().equals(s.resourceId()))
                && (selector.text()==null || selector.text().equals(s.text()))
                && (selector.className()==null || selector.className().equals(s.className()));
    }

    /** 区分读取失败与有效树中的缺失，并拒绝外部实体。 */
    public List<UiState> page(String xml,String packageName) {
        if(xml==null || xml.isBlank() || xml.length()>4_000_000)
            throw new IllegalArgumentException("控件树为空或超限");
        try {
            DocumentBuilderFactory factory=DocumentBuilderFactory.newInstance();
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl",true);
            factory.setFeature("http://xml.org/sax/features/external-general-entities",false);
            factory.setFeature("http://xml.org/sax/features/external-parameter-entities",false);
            factory.setExpandEntityReferences(false);
            Document doc=factory.newDocumentBuilder().parse(new InputSource(new StringReader(xml)));
            if(!"hierarchy".equals(doc.getDocumentElement().getTagName()))throw new IllegalArgumentException("控件树缺少根节点");
            NodeList nodes=doc.getElementsByTagName("node");
            List<UiState> out=new ArrayList<>();
            for(int i=0;i<nodes.getLength();i++){
                Element e=(Element)nodes.item(i);
                if(packageName!=null && !packageName.equals(e.getAttribute("package")))continue;
                out.add(new UiState(true,blankToNull(e.getAttribute("resource-id")),blankToNull(e.getAttribute("class")),
                        blankToNull(e.getAttribute("text")),boolAttr(e,"checked"),boolAttr(e,"selected"),
                        boolAttr(e,"enabled"),boolAttr(e,"clickable"),bounds(e.getAttribute("bounds"))));
            }
            return out;
        } catch(Exception e){throw new IllegalArgumentException("控件树无法完整解析",e);}
    }

    /**
     * 三态布尔：区分「true」「false」「没有这个属性」。
     *
     * <p>不是 {@code Boolean.parseBoolean} —— 那个把任何非 "true" 都当 false，
     * 会把「属性缺失」误判成「状态为否」，正是本类要避免的错。
     */
    private static Boolean boolAttr(Element e, String name) {
        if (!e.hasAttribute(name)) return null;
        String v = e.getAttribute(name).trim();
        if ("true".equalsIgnoreCase(v)) return true;
        if ("false".equalsIgnoreCase(v)) return false;
        return null;
    }

    private static int[] bounds(String raw) {
        if (raw == null || raw.isBlank()) return null;
        Matcher m = BOUNDS.matcher(raw);
        if (!m.find()) return null;
        try {
            return new int[]{Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)),
                    Integer.parseInt(m.group(3)), Integer.parseInt(m.group(4))};
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static String blankToNull(String v) {
        return v == null || v.isBlank() ? null : v;
    }
}
