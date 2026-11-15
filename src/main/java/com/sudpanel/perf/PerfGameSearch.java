package com.sudpanel.perf;

import java.io.StringReader;
import java.time.Duration;
import java.util.*;
import java.util.function.BooleanSupplier;
import java.util.function.IntConsumer;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Element;
import org.xml.sax.InputSource;
import org.xml.sax.helpers.DefaultHandler;

/** 在目标列表自己的可见区域搜索；每次滑动后都检查，最多只反向一次。 */
final class PerfGameSearch {
    enum Result { FOUND, NOT_FOUND, UNREADABLE, AMBIGUOUS, LIMIT, STOPPED }
    interface Device {
        String dump();
        void swipe(int x, int fromY, int toY);
        void tap(int x, int y);
        void pause(long millis);
    }
    static final int MAX_SWIPES = 48;
    // 半屏慢拖降低松手速度，避免RecyclerView的惯性一次越过中间的游戏。
    static final int SWIPE_MILLIS = 1000;
    static final long TIME_LIMIT_NANOS = Duration.ofSeconds(90).toNanos();
    private static final Pattern BOUNDS = Pattern.compile("\\[(-?\\d+),(-?\\d+)\\]\\[(-?\\d+),(-?\\d+)\\]");

    private PerfGameSearch() {}

    static Result find(String game, String itemRid, Device device, BooleanSupplier active,
                       LongSupplier clock, IntConsumer progress) {
        long started = clock.getAsLong();
        int swipes = 0, unreadable = 0;
        for (boolean down : new boolean[] {true, false}) {
            String previous = null;
            int unchanged = 0;
            while (true) {
                if (!active.getAsBoolean()) return Result.STOPPED;
                if (clock.getAsLong() - started >= TIME_LIMIT_NANOS) return Result.LIMIT;
                Frame frame = read(device.dump(), itemRid, game);
                // dump可能阻塞：返回后再次核对停止/时限，禁止迟到的坐标产生点击。
                if (!active.getAsBoolean()) return Result.STOPPED;
                if (clock.getAsLong() - started >= TIME_LIMIT_NANOS) return Result.LIMIT;
                if (frame == null) {
                    if (++unreadable >= 3) return Result.UNREADABLE;
                    device.pause(350);
                    continue;
                }
                unreadable = 0;
                List<Item> matches = frame.items.stream().filter(item -> game.equals(item.text)).toList();
                if (matches.size() > 1) return Result.AMBIGUOUS;
                if (matches.size() == 1) {
                    Rect visible = matches.get(0).bounds;
                    device.tap(visible.centerX(), visible.centerY());
                    return Result.FOUND;
                }
                String signature = frame.signature();
                unchanged = signature.equals(previous) ? unchanged + 1 : 0;
                previous = signature;
                // 两次确认不再移动才换向；到另一端后结束，不重复来回翻找。
                if (unchanged >= 2) break;
                if (swipes >= MAX_SWIPES) return Result.LIMIT;
                Rect viewport = frame.viewport;
                int top = viewport.top + viewport.height() / 4;
                int bottom = viewport.bottom - viewport.height() / 4;
                if (bottom - top < 8) return Result.UNREADABLE;
                progress.accept(++swipes);
                device.swipe(viewport.centerX(), down ? bottom : top, down ? top : bottom);
                device.pause(550);
            }
        }
        return Result.NOT_FOUND;
    }

    private record Rect(int left, int top, int right, int bottom) {
        int centerX() { return left + (right - left) / 2; }
        int centerY() { return top + height() / 2; }
        int height() { return bottom - top; }
        Rect intersect(Rect other) {
            int l = Math.max(left, other.left), t = Math.max(top, other.top);
            int r = Math.min(right, other.right), b = Math.min(bottom, other.bottom);
            return r - l >= 2 && b - t >= 2 ? new Rect(l, t, r, b) : null;
        }
    }
    private record Item(String text, Rect bounds) {}
    private record Frame(List<Item> items, Rect viewport) {
        String signature() { return items.toString(); }
    }

    private static Frame read(String xml, String itemRid, String game) {
        if (xml == null || xml.isBlank() || itemRid == null || itemRid.isBlank()) return null;
        try {
            var factory = DocumentBuilderFactory.newInstance();
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
            factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
            factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
            var builder = factory.newDocumentBuilder();
            builder.setErrorHandler(new DefaultHandler());
            var doc = builder.parse(new InputSource(new StringReader(xml)));
            var nodes = doc.getElementsByTagName("node");
            var candidates = new ArrayList<Element>();
            boolean custom = game.endsWith("(Custom)");
            for (int i = 0; i < nodes.getLength(); i++) {
                Element node = (Element) nodes.item(i);
                String text = node.getAttribute("text");
                if (itemRid.equals(node.getAttribute("resource-id")) && !text.isBlank()
                        && (!custom || text.endsWith("(Custom)"))
                        && !"false".equals(node.getAttribute("visible-to-user")) && rect(node) != null)
                    candidates.add(node);
            }
            if (candidates.isEmpty()) return null;
            // 当前屏已经命中时只需要可见点击区域，不强迫非滚动列表提供滚动容器。
            var visibleMatches = new ArrayList<Item>();
            for (Element node : candidates) {
                if (!game.equals(node.getAttribute("text"))) continue;
                Rect visible = rect(node);
                for (var parent = node.getParentNode(); visible != null && parent instanceof Element element; parent = parent.getParentNode()) {
                    Rect bounds = rect(element);
                    if (bounds != null) visible = visible.intersect(bounds);
                }
                if (visible != null) visibleMatches.add(new Item(game, visible));
            }
            if (!visibleMatches.isEmpty()) return new Frame(List.copyOf(visibleMatches), visibleMatches.get(0).bounds);
            Element fallback = candidates.get(0);
            while (fallback != null) {
                Element ancestor = fallback;
                if (candidates.stream().allMatch(node -> inside(node, ancestor))) break;
                fallback = fallback.getParentNode() instanceof Element parent ? parent : null;
            }
            if (fallback == candidates.get(0) && fallback.getParentNode() instanceof Element parent) fallback = parent;
            while (fallback != null && rect(fallback) == null)
                fallback = fallback.getParentNode() instanceof Element parent ? parent : null;
            var containers = new LinkedHashMap<Element, List<Element>>();
            for (Element node : candidates) {
                Element container = fallback;
                for (var parent = node.getParentNode(); parent instanceof Element element; parent = parent.getParentNode()) {
                    if ("true".equals(element.getAttribute("scrollable")) && rect(element) != null) {
                        container = element;
                        break;
                    }
                }
                if (container == null) return null;
                containers.computeIfAbsent(container, key -> new ArrayList<>()).add(node);
            }
            // 一个rid落在多个滚动列时只接受唯一目标所在列，不猜哪列会包含尚未出现的目标。
            List<Element> selected;
            Element selectedContainer;
            Rect viewport;
            if (containers.size() == 1) {
                var entry = containers.entrySet().iterator().next();
                selected = entry.getValue();
                selectedContainer = entry.getKey();
                viewport = rect(selectedContainer);
            } else {
                var matching = containers.entrySet().stream()
                        .filter(entry -> entry.getValue().stream().anyMatch(node -> game.equals(node.getAttribute("text"))))
                        .toList();
                if (matching.size() != 1) return null;
                selected = matching.get(0).getValue();
                selectedContainer = matching.get(0).getKey();
                viewport = rect(selectedContainer);
            }
            if (viewport == null) return null;
            // 容器可能延伸到屏幕外；与所有有bounds的祖先相交，只在当前可见范围点击/滑动。
            for (var parent = selectedContainer.getParentNode(); parent instanceof Element element; parent = parent.getParentNode()) {
                Rect bounds = rect(element);
                if (bounds != null) {
                    viewport = viewport.intersect(bounds);
                    if (viewport == null) return null;
                }
            }
            var items = new ArrayList<Item>();
            for (Element node : selected) {
                Rect visible = rect(node).intersect(viewport);
                if (visible != null) items.add(new Item(node.getAttribute("text"), visible));
            }
            // 双列可能共用RecyclerView：手势仍落在目标条目所在列，避开中间空隙和其它列。
            if (!items.isEmpty()) {
                int left = items.stream().mapToInt(item -> item.bounds.left).min().orElse(viewport.left);
                int right = items.stream().mapToInt(item -> item.bounds.right).max().orElse(viewport.right);
                viewport = new Rect(left, viewport.top, right, viewport.bottom);
            }
            return items.isEmpty() ? null : new Frame(List.copyOf(items), viewport);
        } catch (Exception invalid) {
            return null;
        }
    }

    private static boolean inside(Element node, Element ancestor) {
        for (var current = node; current != null; current = current.getParentNode() instanceof Element parent ? parent : null)
            if (current == ancestor) return true;
        return false;
    }

    private static Rect rect(Element node) {
        var matcher = BOUNDS.matcher(node.getAttribute("bounds"));
        if (!matcher.matches()) return null;
        try {
            int l = Integer.parseInt(matcher.group(1)), t = Integer.parseInt(matcher.group(2));
            int r = Integer.parseInt(matcher.group(3)), b = Integer.parseInt(matcher.group(4));
            if (l < -100_000 || t < -100_000 || r > 100_000 || b > 100_000 || r - l < 2 || b - t < 2) return null;
            return new Rect(l, t, r, b);
        } catch (NumberFormatException invalid) {
            return null;
        }
    }
}
