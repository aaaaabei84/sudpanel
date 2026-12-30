"""ADB transport selection, screen recognition, and action-scoped log evidence."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import xml.etree.ElementTree as ET
import unicodedata
from decimal import Decimal
from pathlib import Path

HOST = os.getenv("SUDPANEL_DEMO_HOST", "example.demo.host")
GAME = HOST + os.getenv("SUDPANEL_DEMO_GAME", "/example.demo.features.gameroom.presentation.SUDGameRoomActivity")
LOBBY = HOST + os.getenv("SUDPANEL_DEMO_LOBBY", "/example.demo.features.home.shell.SUDHomeActivity")

# Workbench Demo 只写 activity 后缀；宿主包名一律从本地 config 读取，不进源码。
WORKBENCH_GAME = os.getenv("SUDPANEL_DEMO_WORKBENCH_GAME", "/example.demo.features.workbenchgame.presentation.SUDWorkbenchGameActivity")
WORKBENCH_HOME = os.getenv("SUDPANEL_DEMO_WORKBENCH_HOME", "/example.demo.features.workbenchhome.presentation.SUDWorkbenchHomeActivity")


class Blocked(Exception):
    """Missing precondition, unsupported screen, or unavailable evidence."""


def _config_candidates():
    """配置文件候选位置：环境变量覆盖 → 源码布局 → 打包布局 → 当前目录。"""
    here = Path(__file__).resolve()
    candidates = []
    override = os.environ.get("SUDPANEL_CONFIG_DIR")
    if override:
        candidates.append(Path(override) / "android-demo.properties")
    candidates += [
        here.parents[2] / "config/android-demo.properties",  # 源码：<项目根>/config
        here.parents[1] / "config/android-demo.properties",  # 打包：Contents/app/config
        Path.cwd() / "config/android-demo.properties",
    ]
    return candidates


def workbench_host():
    """Workbench Demo 宿主包名，取自 android-demo.properties（本地、gitignore）。

    2026-12-04：打包后目录深度与源码不同（`Contents/app/android-demo` vs `tools/android-demo`），
    单一 `parents[2]` 在包里会指到 `Contents/config` 而落空 —— 因此按候选链查找，
    都找不到才报错，并在异常里列出尝试过的路径。
    """
    candidates = _config_candidates()
    for path in candidates:
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        for line in text.splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "workbench_host" and value.strip():
                return value.strip()
        raise Blocked(f"{path} 缺少 workbench_host 配置项")
    tried = "、".join(str(p) for p in candidates)
    raise Blocked(f"未找到 android-demo.properties（已尝试：{tried}），无法识别 Workbench Demo 宿主")


class Disconnected(Blocked):
    """The already selected Android device is no longer reachable."""


def safe_to_repeat(args):
    if tuple(args[:2]) in (("exec-out", "screencap"), ("logcat", "-d")):
        return True
    return bool(len(args) >= 2 and args[0] == "shell"
                and args[1] in ("date", "getprop", "dumpsys", "pidof", "wm")
                and (args[1] != "wm" or tuple(args[2:]) in (("size",), ("density",))))


class Skipped(Blocked):
    """This Demo version does not expose the requested scenario."""


class Failed(Exception):
    """An observed result differs from the expected result."""


def select_transport(devices, serial=None, kind=None):
    """Bind once to an online adb transport. Never switch phones mid-run."""
    matches = []
    for line in devices.splitlines():
        entry = re.fullmatch(r"(.+?)\s+device\s+(.+)", line.strip())
        if not entry or (serial and entry[1] != serial):
            continue
        name, fields = entry[1], entry[2].split()
        if any(field.startswith("usb:") for field in fields):
            connection = "USB"
        elif (name.rstrip(".").endswith("._adb-tls-connect._tcp")
              or re.fullmatch(r"(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:%_.-]+\]):[0-9]{1,5}", name)):
            connection = "无线 ADB"
        else:
            continue
        if kind and kind != connection:
            continue
        ids = [f[13:] for f in fields if re.fullmatch(r"transport_id:\d+", f)]
        if len(ids) == 1:
            matches.append((name, ids[0], connection))
    if not matches:
        raise Blocked("未找到匹配的在线 Android 真机，请检查 adb devices -l 和调试授权")
    if len(matches) > 1:
        raise Blocked("有多个在线连接，请用 --serial 选择 adb devices -l 中的设备编号")
    return matches[0]


def usb_transport(devices, serial=None):
    return select_transport(devices, serial, "USB")[:2]


def wireless_transport(devices, serial):
    if not serial:
        raise Blocked("须指定无线设备编号")
    return select_transport(devices, serial, "无线 ADB")[:2]


def normalize(value):
    text = "".join(unicodedata.normalize("NFKC", value).lower().split())
    return text.replace("丨", "l").replace("lnfo", "info")


def match_row(rows, label, area):
    x0, y0, x1, y1 = area
    labels = {normalize(s) for s in label.split("|")}
    hits = [
        r
        for r in rows
        if x0 <= r["x"] <= x1 and y0 <= r["y"] <= y1 and normalize(r["text"]) in labels
    ]
    if len(hits) > 1:
        raise Blocked("按钮重名：" + label)
    return hits[0] if hits else None


def fresh_messages(text, stamp):
    messages = []
    continued = False
    for line in text.splitlines():
        fields = line.split(maxsplit=1)
        if not fields or not re.fullmatch(r"\d+\.\d+", fields[0]):
            continue
        # logcat usually prints milliseconds, while date supplies nanoseconds.
        # Ambiguous messages in the same rounded millisecond are discarded.
        if Decimal(fields[0]) < Decimal(stamp):
            continue
        header, marker, body = line.partition('] "')
        if marker and re.search(r'\[(?:[A-Z]+:)?CONSOLE(?::\d+)?$', header):
            messages.append(body.split('", source:', 1)[0])
            continued = '", source:' not in body
        elif continued and "chromium:" in line:
            fragment = line.partition("chromium:")[2]
            messages[-1] += fragment.split('", source:', 1)[0].strip()
            continued = '", source:' not in fragment
    return "\n".join(messages)


def command(args, timeout=12, binary=False):
    try:
        r = subprocess.run(args, capture_output=True, timeout=timeout, check=True)
    except (subprocess.SubprocessError, OSError) as exc:
        raise Blocked(
            "命令未完成：" + str(args[0]) + " / " + type(exc).__name__
        ) from exc
    return r.stdout if binary else r.stdout.decode(errors="replace")


def vision_binary(cache, name="vision"):
    source = Path(__file__).with_name(name + ".swift")
    bundled = source.with_name(name)
    if os.access(bundled, os.X_OK):
        return bundled
    key = hashlib.sha256(source.read_bytes()).hexdigest()[:16]
    target = cache / (name + "-" + key)
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            build = Path(tmp) / "ocr"
            command(["swiftc", str(source), "-o", str(build)], timeout=120)
            os.replace(build, target)
    return target


class Device:
    host = HOST
    game = GAME
    lobby = LOBBY

    def bind_runtime_home(self):
        foreground = self.activity()
        if foreground.endswith(WORKBENCH_GAME):
            host = workbench_host()  # 缺配置时抛 Blocked，信息指向配置文件
            if foreground != host + WORKBENCH_GAME:
                raise Blocked("前台 Workbench Demo 与配置的 workbench_host 不一致")
            self.host = host
            self.game = foreground
            self.lobby = host + WORKBENCH_HOME
        elif foreground != GAME:
            raise Blocked("请先把要测的 Runtime Demo 首页打开到手机前台")
        self.runtime_home(check_only=True)

    def __init__(self, serial, workspace, wireless=False, usb=False):
        adb = (
            os.getenv("ANDROID_ADB")
            or shutil.which("adb")
            or str(Path.home() / "Library/Android/sdk/platform-tools/adb")
        )
        kind = "无线 ADB" if wireless else ("USB" if usb else None)
        self.serial, transport, self.connection = select_transport(command([adb, "devices", "-l"]), serial, kind)
        self.prefix = [adb, "-t", transport]
        self.scroll_section = (0.81, 0.42)
        self.workspace = workspace
        cache = Path.home() / "Library/Caches/SudPanel/android-demo"
        cache.mkdir(parents=True, exist_ok=True, mode=0o700)
        hardware_id = self.shell("getprop", "ro.serialno").strip() if self.connection == "无线 ADB" else self.serial
        if not hardware_id or hardware_id.lower() == "unknown":
            raise Blocked("无法核实无线手机与 USB 的设备锁标识")
        self.lock = (
            cache / (hashlib.sha256(hardware_id.encode()).hexdigest() + ".lock")
        ).open("a")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise Blocked("另一轮 Demo 自动化正在使用这台手机") from exc
        self.hardware_id = hardware_id
        self.helper_cache = cache
        self.console_fallback = False
        self.vision = vision_binary(cache)
        self.image = workspace / "current.png"
        self.screen()

    def adb(self, *args, **options):
        if getattr(self, "disconnected", False):
            raise Disconnected("测试设备已离线")
        try:
            return command(self.prefix + list(args), **options)
        except Blocked:
            if not hasattr(self, "hardware_id") or self.connection != "无线 ADB":
                raise
            adb = self.prefix[0]
            devices = command([adb, "devices", "-l"])
            try:
                _, current_transport, _ = select_transport(devices, self.serial, self.connection)
            except Blocked:
                current_transport = None
            if current_transport == self.prefix[-1]:
                raise
            # Never connect to an arbitrary neighbouring phone or reissue a tap.
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                try:
                    _, transport, _ = select_transport(devices, self.serial, self.connection)
                    prefix = [adb, "-t", transport]
                    if command(prefix + ["shell", "getprop", "ro.serialno"]).strip() == self.hardware_id:
                        self.prefix = prefix
                        break
                except Blocked:
                    pass
                time.sleep(2)
                devices = command([adb, "devices", "-l"])
            else:
                self.disconnected = True
                raise Disconnected("无线 ADB 已掉线，40 秒内未重新发现同一台手机")
            if not safe_to_repeat(args):
                raise Blocked("连接已恢复；之前的操作可能已经生效，未重复执行")
            return command(self.prefix + list(args), **options)

    def shell(self, *args):
        return self.adb("shell", *map(str, args))

    def activity(self):
        s = self.shell("dumpsys", "activity", "activities")
        m = re.search(r"topResumedActivity=.*? u\d+ ([^ }]+)", s)
        return m[1] if m else ""

    def guard(self, expected=GAME):
        if self.activity() != (self.game if expected == GAME else expected):
            raise Blocked("前台不是预期页面，已停止输入")

    def screen(self):
        self.image.write_bytes(self.adb("exec-out", "screencap", "-p", binary=True))
        data = json.loads(command([str(self.vision), str(self.image)]))
        self.width, self.height = data["width"], data["height"]
        self.rows = data["rows"]
        return self.rows

    def tap(self, x, y, activity=GAME):
        self.guard(activity)
        self.shell("input", "tap", round(x * self.width), round(y * self.height))
        time.sleep(0.23)

    def swipe(self, direction=1, section=(0.81, 0.42)):
        self.guard()
        y0, y1 = section if direction > 0 else section[::-1]
        x = int(0.47 * self.width)
        self.shell(
            "input", "swipe", x, int(y0 * self.height), x, int(y1 * self.height), 530
        )
        time.sleep(1.0)

    def button(
        self,
        name,
        area=(0, 0.08, 1, 0.89),
        scroll=0,
        activity=GAME,
        section=None,
    ):
        for i in range(abs(scroll) + 1):
            row = match_row(self.screen(), name, area)
            if row:
                # Unity ScrollRect can continue coasting after touch-up.
                for _ in range(3):
                    current = match_row(self.screen(), name, area)
                    if current is None:
                        continue
                    stable = abs(current["y"] - row["y"]) < 0.008
                    row = current
                    if stable:
                        break
                else:
                    raise Blocked("按钮位置尚未稳定：" + name)
                action_mark = self.mark() if activity == GAME else None
                self.tap(row["x"], row["y"], activity)
                return action_mark
            if i < abs(scroll):
                self.swipe(1 if scroll > 0 else -1, section or self.scroll_section)
        raise Blocked("未定位按钮：" + name)

    def record_check(self, channel, status):
        checks = getattr(self, "checks", None)
        if checks is not None:
            rank = {"PASS": 1, "BLOCKED": 2, "FAIL": 3}
            if rank[status] >= rank.get(checks.get(channel), 0):
                checks[channel] = status

    def observation(self, channel, message):
        # Callers supply only public test labels, status values and media timings.
        if hasattr(self, "evidence"):
            row = {"channel": channel, "value": message}
            if row not in self.evidence:
                self.evidence.append(row)

    def visible(self, pattern, timeout=4, area=(0, 0.08, 1, 0.89)):
        until = time.monotonic() + timeout
        while True:
            selected = [
                r["text"]
                for r in self.screen()
                if area[0] <= r["x"] <= area[2] and area[1] <= r["y"] <= area[3]
            ]
            text = normalize(" ".join(selected))
            if re.search(pattern, text, re.I):
                self.record_check("screen", "PASS")
                return text
            if time.monotonic() >= until:
                self.record_check("screen", "FAIL")
                raise Failed("页面未出现预期结果：" + pattern)
            time.sleep(0.15)

    def open_first_recent(self):
        self.guard(LOBBY)
        for attempt in range(4):
            raw = self.adb("exec-out", "uiautomator", "dump", "/dev/tty")
            xml, end, _ = raw.partition("</hierarchy>")
            if not end:
                raise Blocked("无法读取 测试宿主 最近下载列表")
            try:
                nodes = list(ET.fromstring(xml + end).iter("node"))
            except ET.ParseError as exc:
                raise Blocked("最近下载列表结构不可读") from exc
            def field(node):
                return node.get("resource-id", "").split("/")[-1]
            if any(field(n) == "sud_pink_home_recent_limit" for n in nodes):
                break
            self.guard(LOBBY)
            if attempt == 3:
                raise Blocked("没有找到最近下载列表顶部")
            self.shell("input", "swipe", self.width//2, int(.57*self.height),
                       self.width//2, int(.86*self.height), 400)
            time.sleep(.4)
        cards = []
        for node in nodes:
            if field(node) != "sud_pink_home_layout_recent_download_content":
                continue
            bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
            if bounds:
                x, y, right, bottom = map(int, bounds.groups())
                if right > x and bottom > y:
                    cards.append((y, x, right, bottom, node))
        if not cards:
            raise Blocked("最近下载列表没有可打开的 Demo")
        y, x, right, bottom, row = min(cards, key=lambda c: c[0])
        fields = {field(n): n.get("text", "") for n in row.iter("node")}
        name = fields.get("sud_pink_home_tv_game_name")
        version = fields.get("sud_pink_home_tv_version_chip", "")
        if not name:
            raise Blocked("最近下载首项名称不可读")
        selected = (name, version)
        if getattr(self, "selected_recent", selected) != selected:
            raise Blocked("最近下载首项已变化，本轮停止切换测试包")
        self.selected_recent = selected
        self.guard(LOBBY)
        self.shell("input", "tap", (x+right)//2, (y+bottom)//2)
        return " ".join(selected).strip()

    def runtime_home(self, check_only=False):
        for _ in range(4):
            self.guard()
            rows = self.screen()
            labels = [normalize(r["text"]) for r in rows]
            titles = [normalize(r["text"]) for r in rows if r["y"] < .17]
            if {"基础", "文件系统", "网络"} <= set(labels):
                for title in titles:
                    match = re.search(r"runtimev3(c#)?api", title)
                    if match:
                        detected = "plugin" if match[1] else "original"
                        if getattr(self, "runtime_profile", detected) != detected:
                            raise Blocked("Runtime 首页类型在本轮发生变化")
                        self.runtime_profile = detected
                        return
            if check_only:
                break
            back = match_row(rows, "返回", (0, 0.06, 0.25, 0.2))
            if not back:
                back = match_row(rows, "<|‹|〈|←", (0, .045, .11, .105))
            if not back and getattr(self, "runtime_profile", None) == "original":
                known = ("基础", "设备", "文件系统", "数据缓存", "网络", "窗口", "位置", "权限", "渲染", "测试例")
                if any(.045 < r["y"] < .10 and r["x"] < .62 and
                       normalize(r["text"]).lstrip("<〈‹←").startswith(known) for r in rows):
                    back = {"x": .058, "y": .074}
            if not back:
                break
            self.tap(back["x"], back["y"])
            time.sleep(0.45)
        raise Blocked("请打开 Runtime 原始包或插件包的 Demo 首页")

    def open_runtime(self, menu, page=None):
        self.runtime_home()
        self.button(menu)
        if page:
            time.sleep(0.35)
            if self.runtime_profile == "original":
                page = {"上传":"Upload","下载":"Download","fsm":"文件系统旧测试例"}.get(page, page)
            self.button(page, scroll=4)
        time.sleep(0.45)
        self.guard()

    def mark(self):
        pid = self.shell("pidof", "-s", self.host).strip()
        stamp = self.shell("date", "+%s.%N").strip()
        if not pid.isdecimal() or not re.fullmatch(r"\d+\.\d+", stamp):
            raise Blocked("无法取得日志进程或设备时间")
        return pid, stamp

    def logs(self, mark):
        messages = self._action_logs(mark)
        if getattr(self, "runtime_profile", None) == "original":
            return "\n".join(re.sub(r"^(?:>>>|<<<)\s*", "", line).strip() for line in messages.splitlines())
        return messages

    def _action_logs(self, mark):
        pid, stamp = mark
        if self.shell("pidof", "-s", self.host).strip() != pid:
            raise Blocked("宿主进程已更换")
        if self.console_fallback:
            try:
                messages = self.console_logs(pid, stamp)
                if messages and hasattr(self, "log_sources"):
                    self.log_sources.add("vConsole")
                return messages
            except Blocked:
                self.console_fallback = False
        text = self.adb("logcat", "-d", "--pid=" + pid, "-v", "epoch", "-T", stamp, "chromium:I", "*:S")
        messages = fresh_messages(text, stamp)
        if messages:
            if hasattr(self, "log_sources"):
                self.log_sources.add("logcat")
            return messages
        try:
            messages = self.console_logs(pid, stamp)
        except Blocked:
            return ""
        if messages:
            self.console_fallback = True
            if hasattr(self, "log_sources"):
                self.log_sources.add("vConsole")
        return messages

    def console_logs(self, pid, stamp):
        helper = vision_binary(self.helper_cache, "console_reader")
        port = self.adb("forward", "tcp:0", "localabstract:webview_devtools_remote_" + pid).strip()
        if not port.isdecimal():
            raise Blocked("无法读取当前宿主的 vConsole 日志")
        try:
            values = json.loads(command([str(helper), port, stamp], timeout=5))
            if self.shell("pidof", "-s", self.host).strip() != pid:
                raise Blocked("宿主进程已更换")
            # Match logcat's representation of multi-line Unity console objects.
            return "\n".join("".join(part.strip() for part in v.splitlines()) for v in values)
        finally:
            self.adb("forward", "--remove", "tcp:" + port)

    def expect_log(self, mark, pattern, timeout=7, record=True):
        deadline = time.monotonic() + timeout
        while True:
            text = self.logs(mark)
            hit = re.search(pattern, text, re.I | re.M)
            if hit:
                if record: self.record_check("log", "PASS")
                return hit
            if time.monotonic() >= deadline:
                if not text.strip():
                    if record: self.record_check("log", "BLOCKED")
                    raise Blocked("动作后没有可读日志：" + pattern)
                if record: self.record_check("log", "FAIL")
                if "True" in pattern and re.search(
                    pattern.replace("True", "False"), text, re.I | re.M
                ):
                    raise Failed("实际返回 False；预期 True：" + pattern)
                raise Failed("动作后未取得预期日志：" + pattern)
            time.sleep(0.28)
