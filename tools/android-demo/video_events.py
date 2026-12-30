"""Check actual player event deliveries separately from on/off acknowledgements."""

import re
import time

from device import Blocked, Failed, GAME, normalize
from scenarios import video_control


def event_pattern(name):
    payload = ""
    if name in ("TimeUpdate", "Progress"):
        payload = r"[ \t]+(\d+(?:\.\d+)?)/(\d+(?:\.\d+)?)"
    if name == "Error":
        payload = r"[ \t]+[^\n]+"
    return (
        r"^\[OpenPass API\] (?:sud\.createVideo|video\.\w+) => 视频事件[:：][ \t]*"
        + re.escape(name)
        + payload
        + "$"
    )


def playback_advanced(text):
    for current, duration in re.findall(event_pattern("TimeUpdate"), text, re.M | re.I):
        try:
            if 0 < float(current) <= float(duration):
                return True
        except ValueError:
            continue
    return False


def player_times(rows):
    clocks = []
    for r in rows:
        m = re.fullmatch(r"(\d{1,2}):(\d{2})", r["text"].strip())
        if m and 0.085 < r["y"] < 0.32 and 0.12 < r["x"] < 0.8 and int(m[2]) < 60:
            clocks.append((r["x"], r["y"], int(m[1]) * 60 + int(m[2])))
    if len(clocks) == 2:
        left, right = sorted(clocks)
        if (
            abs(left[1] - right[1]) <= 0.025
            and 0 <= left[2] <= right[2]
            and right[2] > 0
        ):
            return left[2], right[2]
    return None


class VideoEvents:
    def __init__(self, buttons):
        self.buttons = buttons
        self.create_mark = None
        self.marks = {}
        self.acknowledgements = {}
        self.witness = set()
        self.unregistered = set()

    def control(self, d, name):
        return video_control(d, name, self.buttons)

    def create(self, d, _):
        self.create_mark = self.control(d, "创建视频")
        d.expect_log(
            self.create_mark, r"^\[OpenPass API\] sud\.createVideo => 视频实例已创建"
        )
        d.visible(
            r"视频实例已创建|视频事件[:：](?:loadedmetadata|loadeddata|loadstart|resize)"
        )
        return "已创建本轮独立视频实例"

    def observe(self, name, action):
        def check(d, _):
            mark = self.create_mark if action == "create" else self.marks.get(action)
            if mark is None:
                raise Blocked("本轮缺少触发操作：" + action)
            hit = d.expect_log(mark, event_pattern(name), timeout=8)
            d.observation("log", hit[0].split(" => ", 1)[1][:120])
            if name == "Progress" and float(hit[1]) > float(hit[2]) + 1:
                d.record_check("log", "FAIL")
                raise Failed("缓冲时间超过视频总时长")
            if name == "TimeUpdate" and not playback_advanced(d.logs(mark)):
                raise Failed("TimeUpdate 回调未返回有效的正播放时间和时长")
            if name == "TimeUpdate":
                clocks = player_times(d.screen())
                if clocks is not None:
                    elapsed, duration = clocks
                    values = re.findall(event_pattern(name), d.logs(mark), re.M | re.I)
                    if not any(
                        abs(float(t) - elapsed) <= 4 and abs(float(end) - duration) <= 2
                        for t, end in values
                    ):
                        d.record_check("screen", "FAIL")
                        raise Failed("原生播放器的进度或时长与 TimeUpdate 不一致")
                    d.record_check("screen", "PASS")
                    d.observation("screen", f"播放器 {elapsed}/{duration} 秒")
            self.witness.add(name)
            return name + " 实际回调已收到"

        return check

    def listen(self, prefix, names):
        def check(d, _):
            for name in names:
                button = prefix + name
                mark = self.control(d, button)
                state = "已注册" if prefix == "on" else "已取消"
                d.expect_log(
                    mark,
                    r"^\[OpenPass API\] video\."
                    + button
                    + " => "
                    + button
                    + " 监听"
                    + state,
                )
                if prefix == "off":
                    self.unregistered.add(name)
            return "、".join(prefix + n for n in names)

        return check

    def stimulus(self, key, btn, api, result):
        def check(d, _):
            mark = self.control(d, btn)
            expression = (
                r"^\[OpenPass API\] video\."
                + re.escape(api)
                + " => "
                + re.escape(result)
                + "$"
            )
            d.expect_log(mark, expression)
            self.marks[key] = mark
            self.acknowledgements[key] = expression
            d.visible(
                re.escape(normalize(result))
                + r"|视频事件[:：](?:play|playing|timeupdate|pause|ratechange)"
            )
            return result

        return check

    def silence(self, d, _):
        actions = {
            "Play": "off-play",
            "Playing": "off-play",
            "TimeUpdate": "off-play",
            "Pause": "off-pause",
            "RateChange": "off-rate",
        }
        for name, action in actions.items():
            if (
                name not in self.witness
                or name not in self.unregistered
                or action not in self.marks
            ):
                raise Blocked("未核实取消前后对应操作：" + name)
        time.sleep(2)
        for name, action in actions.items():
            text = d.logs(self.marks[action])
            if not re.search(self.acknowledgements[action], text, re.M):
                raise Blocked("缺少本次取消后的真实操作日志")
            if re.search(event_pattern(name), text, re.M | re.I):
                d.record_check("log", "FAIL")
                raise Failed("取消后仍收到 " + name)
        d.record_check("log", "PASS")
        return "5 个已验证能触发的事件在取消后重测，观察期内未再上报"

    def end(self, d, _):
        mark = self.marks.get("long-play")
        if not mark:
            raise Blocked("缺少本次播放操作")
        d.expect_log(mark, event_pattern("Ended"), timeout=95)
        d.expect_log(
            mark,
            r"^\[OpenPass API\] (?:video\.\w+|sud\.createVideo) => 已切换视频并继续播放$",
            timeout=10,
        )
        return "收到 Ended，随后 Demo 切换片源并重新播放"


def fullscreen(direction, buttons):
    def check(d, _):
        control = "全屏(" + str(direction) + ")"
        mark = video_control(d, control, buttons)
        d.expect_log(mark, r"^\[OpenPass API\] video\.requestFullScreen => 视频已全屏$")
        try:
            orientation = re.search(
                r"Viewport INTERNAL: displayId=0,[^\n]*?orientation=(\d+)",
                d.shell("dumpsys", "input"),
            )
            rows = d.screen()
            layout = "横屏" if d.width > d.height else "竖屏"
            if direction and layout != "横屏":
                raise Failed(control + " 返回成功，但 Android 截图仍为竖屏")
            if not direction and layout != "竖屏":
                raise Failed(control + " 返回成功，但 Android 截图仍为横屏")
            # A portrait display alone does not establish that the player expanded.
            if any("返回api测试" in normalize(r["text"]) for r in rows):
                raise Failed("全屏回调后仍显示 Demo 底部返回按钮")
            d.record_check("screen", "PASS")
            if orientation:
                d.record_check("android", "PASS")
            return (
                control
                + " 已核对玩家画面布局："
                + layout
                + (("，Android rotation=" + orientation[1]) if orientation else "")
            )
        finally:
            # Android Back is only safe when the full-screen player is confirmed.
            if d.activity() == GAME:
                rows = d.screen()
                in_demo = any("返回api测试" in normalize(r["text"]) for r in rows)
                if not in_demo:
                    clocks = [
                        r
                        for r in rows
                        if re.fullmatch(r"\d{1,2}:\d{2}", r["text"].strip())
                        and r["y"] > 0.08
                    ]
                    if clocks:
                        d.shell("input", "keyevent", 4)
                        time.sleep(0.5)
                rows = d.screen()
                if any("返回api测试" in normalize(r["text"]) for r in rows):
                    exit_mark = video_control(d, "退出全屏", buttons)
                    d.expect_log(
                        exit_mark,
                        r"^\[OpenPass API\] video\.exitFullScreen => 视频已退出全屏$",
                    )
                    d.visible(r"视频已退出全屏|视频事件[:：]resize")
                else:
                    raise Blocked("缺少可验证的退出全屏入口")

    return check
