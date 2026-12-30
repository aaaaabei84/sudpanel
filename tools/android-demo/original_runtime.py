"""Cocos Runtime V3 UI and callback contracts. Report identities come from the common suite."""

import base64
import io
import zipfile
import json
import re
import secrets
import time
from dataclasses import replace
from device import Blocked, Failed, Skipped, LOBBY, normalize, match_row
import scenarios as sc
from system_info import FIELDS, log_values, device_values, compare, page_values

ALL = (0, 0.08, 1, 0.96)


def obj(d, m, expression, timeout=10):
    hit = d.expect_log(m, expression + r"\s*(\{[^\n]*\})", timeout=timeout)
    raw = hit[1]
    try:
        return json.loads(raw)
    except ValueError:
        # Android's console prints the embedded HTTP ETag quotes without escaping.
        raw = re.sub(
            r'("etag"\s*:\s*")(W/)?"([^"\r\n]*)""', r'\1\2\3"', raw, flags=re.I
        )
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise Blocked("回调日志序列化不完整，无法核对返回值") from exc


def system(api):
    def check(d, m):
        text = d.logs(m)
        logged = log_values(text, api)
        expected = device_values(d, FIELDS[api])
        # Original exposes several synchronous results only inside its scrollable JSON label.
        seen = {}
        for i in range(4):
            rows = d.screen()
            try:
                seen.update(page_values(rows, api))
            except Blocked:
                pass
            if logged or set(FIELDS[api]) <= seen.keys():
                break
            if i < 3:
                d.swipe(1)
        d.system_fields = {
            k: {
                "android": expected.get(k),
                "log": (logged or {}).get(k),
                "screen": seen.get(k),
            }
            for k in FIELDS[api]
        }
        if logged:
            compare(api, logged, expected, "回调")
            d.record_check("log", "PASS")
        if not logged or seen:
            comparable_keys = [
                k for k in seen if k in expected and k != "statusBarHeight"
            ]
            if logged:
                from system_info import comparable

                if any(
                    comparable(k, seen[k]) != comparable(k, expected[k])
                    for k in comparable_keys
                ):
                    raise Failed("可读页面字段与手机不符")
            else:
                compare(api, seen, expected, "页面")
            if comparable_keys:
                d.record_check("screen", "PASS")
        d.record_check("android", "PASS")
        return "按共同字段与 Android 对照"

    return check


def upload_case(n):
    def check(d, _):
        y = (0.257, 0.457, 0.657, 0.857)[n]
        m = d.button("上传", area=(0.08, y - 0.052, 0.48, y + 0.052))
        d.expect_log(
            m,
            r'^uploadFile params: .*"url":\s*"'
            + ("http" if n == 1 else "https" if n in (0, 2) else "https?")
            + r"://",
        )
        res = obj(d, m, r"^uploadFile " + ("success" if n < 2 else "fail") + ":", 20)
        if n < 2 and res.get("statusCode") != 200:
            raise Failed("HTTP 状态码不为 200")
        if n >= 2:
            msg = res.get("errMsg", "")
            if not re.search(
                r"no such file|not found|enoent"
                if n == 2
                else r"timeout|timed out|after 1000ms",
                msg,
                re.I,
            ):
                raise Failed(
                    "实际错误："
                    + (
                        "permission denied"
                        if "permission denied" in msg
                        else "未返回预期原因"
                    )
                )
        d.expect_log(m, r"^uploadFile complete")
        d.visible("测试成功", area=(0, y - 0.115, 1, y + 0.10))
        return "上传回调和对应卡片结果符合预期"

    return check


def listeners(upload):
    verb = "上传" if upload else "下载"
    api = "upload" if upload else "download"

    def check(d, _):
        d.button("监听响应头", scroll=8, area=ALL)
        d.button("监听进度", scroll=3, area=ALL)
        m = d.button(verb, area=(0, 0.10, 0.22, 0.94))
        h = obj(d, m, "^" + api + "Task.onHeadersReceived event:", 45).get("header")
        result = obj(d, m, "^" + api + "File success:", 45)
        if not isinstance(h, dict) or not h or result.get("statusCode") != 200:
            raise Failed("响应头为空或最终状态码不符")
        if len(h) != len(result.get("header", {})):
            raise Failed("响应头回调与最终结果数量不一致")
        d.expect_log(m, "^" + api + "File complete")
        # The original Download demo renders the header below its action row.
        field = next(
            (
                r
                for r in d.screen()
                if 0.10 < r["y"] and normalize(r["text"]).startswith("header:")
            ),
            None,
        )
        if field and field["y"] > 0.74:
            d.swipe(1, section=(0.69, 0.32))
        d.visible(
            "header[:：].{0,160}(?:content-type|connection|content-length|date|etag)|(?:content-type|connection|content-length).{0,5}[:：].{1,40}",
            area=ALL,
        )
        if not upload:
            o = obj(d, m, "^downloadTask.onProgressUpdate event:")
            if (
                not all(
                    type(o.get(k)) is int
                    for k in (
                        "progress",
                        "totalBytesWritten",
                        "totalBytesExpectedToWrite",
                    )
                )
                or o["totalBytesExpectedToWrite"] <= 0
                or not 0 <= o["progress"] <= 100
                or not 0 <= o["totalBytesWritten"] <= o["totalBytesExpectedToWrite"]
            ):
                raise Failed("进度字段越界")
        return f"HTTP 200，实际响应头 {len(h)} 个，页面有回填"

    return check


def download(d, _):
    for y, status in ((0.235, 200), (0.408, 404)):
        m = d.button("下载", area=(0.67, y - 0.05, 0.90, y + 0.05))
        res = obj(d, m, r"^downloadFile (?:success|fail):", 25)
        if res.get("statusCode") != status:
            raise Failed(f"预期 {status}，实际 {res.get('statusCode')}")
    return "正常文件 200、缺失资源 404"


def sensor(data):
    def check(d, m):
        api, fields = data
        if api == "onDeviceMotionChange":
            d.expect_log(
                m, r"^onDeviceMotionChange params: function[^\n]*JSON[.]stringify"
            )
            # The original handler only assigns JSON to a label. No separate callback is logged.
            d.visible(
                r"alpha.{0,5}[-+]?\d+(?:[.,]\d+)?.{0,20}beta.{0,6}[-+]?\d+(?:[.,]\d+)?.{0,20}gamm.{0,8}[-+]?\d+",
                area=(0, 0.48, 1, 0.57),
            )
            return "原始回调将三轴数据写入页面，三个返回角度均有数值"
        hit = obj(d, m, re.escape(api) + r" (?:event|callback|params):")
        if not all(isinstance(hit.get(k), (int, float)) for k in fields):
            raise Failed("传感器事件数据缺少数值")
        if api == "onAccelerometerChange":
            # Cocos packs XYZ into one line. OCR often reads the axis letters as digits.
            d.visible(
                r"x.{0,4}[:：][-+]?\d+(?:[.,]\d+)?.{0,10}[-+]?\d+[.,]\d+.{0,16}[-+]?\d+[.,]\d+",
                area=(0, 0.34, 1, 0.40),
            )
        else:
            for k in fields[:3]:
                d.visible(re.escape(k) + r'["”]?[:：][-+]?[\do]')
        return "收到带数值的传感器事件，页面已更新"

    return check


def location(d, m):
    sc.one_time_permission(d)
    hit = d.expect_log(m, r"^getLocation (success|fail):\s*(\{.*\})", timeout=15)
    r = json.loads(hit[2])
    if hit[1] == "fail":
        if d.shell("cmd", "location", "is-location-enabled").strip() != "false":
            raise Blocked("定位失败且系统定位未关闭")
        d.visible(
            "定位失败|getlocation.*fail|权限|location.*(?:off|disabled)|定位服务未开启"
        )
        return "系统定位关闭，取得失败回调"
    if not (-90 <= r["latitude"] <= 90 and -180 <= r["longitude"] <= 180):
        raise Failed("返回坐标越界")
    d.visible("经度|纬度|longitude|latitude")
    return "有效定位坐标"


def battery(d, m):
    hit = obj(d, m, r"^getBatteryInfo(?:Sync)? (?:result|success|return):")
    level = int(re.search(r"(?m)^\s*level:\s*(\d+)", d.shell("dumpsys", "battery"))[1])
    if hit.get("level") != level:
        raise Failed("电量与 Android 不一致")
    d.visible("设备电量[:：]" + str(level))
    d.record_check("android", "PASS")
    return "设备、回调与页面电量一致"


def exit_game(d, _):
    m = d.button("退出", area=(0, 0.525, 0.4, 0.71))
    if not re.search(r"exit(?:MiniProgram|Application)", d.logs(m), re.I):
        d.observation("android", "检查退出后的宿主 Activity")
    for i in range(12):
        if d.activity() == d.lobby:
            if d.lobby != LOBBY:
                d.record_check("android", "PASS")
                return "已回到 工作台宿主 工作台首页"
            d.visible("最近下载", area=(0, 0.1, 1, 0.75))
            d.record_check("android", "PASS")
            return "退出后已回到 测试宿主 最近下载"
        time.sleep(0.25)
    raise Failed("未返回宿主")


def missing_reset(d, _):
    if match_row(d.screen(), "恢复", ALL):
        raise Blocked("发现恢复控件，需要验证恢复后的字体")
    raise Skipped("原始包字体页仅提供加载和改变字体，无恢复入口")


def screen_listen(d, m):
    d.expect_log(m, r"onUserCaptureScreen params: function")
    state = d.visible("监听中|用户截屏了|监听成功|nopermission")
    if "nopermission" in state or "no permission" in d.logs(m):
        raise Blocked("相册读取权限不足，截屏监听注册失败")
    return "截屏监听已开启"


def touch(d, _):
    m = d.button("添加监听", area=(0, 0.15, 0.5, 0.22))
    try:
        d.expect_log(m, r"onTouchStart params: function")
        d.tap(0.45, 0.26)
        d.visible(r"开始位置.{0,8}\d+")
    finally:
        m = d.button("取消监听", area=(0.5, 0.15, 1, 0.22))
        d.expect_log(m, r"offTouchStart")
    return "触摸坐标已更新，监听已移除"


def fps(d, m):
    val = d.expect_log(m, r"setPreferredFramesPerSecond params: (\d+)")[1]
    d.visible("当前帧率[:：]" + val + r"(?!\d)")
    return "回调设置值与当前帧率一致"


def adapt(group):
    key = group.id

    def update(i, s):
        if key == "system":
            api = s.name
            return replace(
                s,
                button=s.button + "|" + s.name.replace("Info", "lnfo"),
                log="",
                fn=system(api),
            )
        if key in ("accel", "gyro", "motion", "compass"):
            op, event, fields = {
                "accel": ("Accelerometer", "AccelerometerChange", ("x", "y", "z")),
                "gyro": ("Gyroscope", "GyroscopeChange", ("x", "y", "z")),
                "motion": (
                    "DeviceMotionListening",
                    "DeviceMotionChange",
                    ("alpha", "beta", "gamma"),
                ),
                "compass": ("Compass", "CompassChange", ("direction",)),
            }[key]
            logs = (
                "start" + op + " success:",
                "",
                "off" + event + r" (?:params|disable)",
                "stop" + op + " success:",
            )
            uis = (
                "监听成功|监听中",
                "",
                "取消监听|未监听|停止获取成功",
                "停止成功|未监听",
            )
            return replace(
                s,
                log=logs[i],
                ui=uis[i],
                fn=sensor(("on" + event, fields)) if i == 1 else None,
            )
        if key == "lifecycle" and i < 2:
            return replace(
                s,
                area=(0, 0.18 + i * 0.2, 0.35, 0.26 + i * 0.2),
                log="on" + ("Hide", "Show")[i] + " params: function",
            )
        if key == "error":
            return replace(
                s,
                area=(0, 0.59, 0.38, 0.67) if i == 0 else ALL,
                log="onError params: function"
                if i == 0
                else "onError event:.*监听全局错误事件",
            )
        if key == "battery":
            return replace(s, log="", fn=battery)
        if key == "performance":
            return replace(s, log="triggerGC params:")
        if key == "fps":
            return replace(s, log="", fn=fps)
        if key == "font":
            if i == 2:
                return replace(s, button="", log="", ui="", fn=missing_reset)
            return replace(
                s,
                log=(
                    "loadFont (?:params|result|success):",
                    "changeFontFamily success:",
                )[i],
                ui=("loadsuccess|加载成功！", "")[i],
                area=(0, 0.205, 0.85, 0.25),
            )
        if key == "debug":
            return replace(
                s,
                area=(0.52 if i == 1 else 0, 0.12, 1 if i == 1 else 0.49, 0.2),
                log=r"^setEnableDebug params: enableDebug: false"
                if i == 1
                else "setEnableDebug success:",
                ui="发起禁用开始成功完成" if i == 1 else "发起启用开始成功",
            )
        if key == "screen":
            if i == 0:
                return replace(
                    s, log="", ui="", fn=screen_listen, area=(0, 0.19, 0.25, 0.25)
                )
            return replace(
                s, log=r"(?:offUserCaptureScreen|onUserCaptureScreen disable)"
            )
        if key == "window" and i != 1:
            return replace(
                s,
                log=(
                    "onWindowResize params: function"
                    if i == 0
                    else "offWindowResize params: function"
                ),
                area=(0, 0.46, 1, 0.56),
            )
        if key == "vibrate":
            return replace(s, button=s.button.replace("震", "振"), ui="(?:震|振)动成功")
        if key.startswith("location-"):
            return replace(
                s, button=s.button + "|" + s.name.replace("wgs84", "wgc84"), fn=location
            )
        if key.startswith("auth-"):
            return replace(s, area=(0, 0.31, 0.48, 0.74))
        direct = {
            "brotli": archive("length"),
            "brotli-content": archive("content"),
            "brotli-invalid": archive("invalid"),
            "zip": archive("zip"),
            "cache": cache_files,
            "storage": storage,
            "clipboard": clipboard,
            "upload": upload_case(0),
            "upload-http": upload_case(1),
            "upload-missing": upload_case(2),
            "upload-timeout": upload_case(3),
            "upload-headers": listeners(True),
            "download-events": listeners(False),
            "download-cancel": cancel_download,
            "keyboard": keyboard,
            "download": download,
            "touch": touch,
            "exit": exit_game,
        }
        if key in direct:
            return replace(s, fn=direct[key])
        return s

    return replace(group, steps=tuple(update(i, s) for i, s in enumerate(group.steps)))


def fetch_fixture(d, url, cache=False):
    sc.edit(d, 0.46, 0.19, url)
    m = d.button("下载" if cache else "获取临时文件", area=(0, 0.215, 1, 0.285))
    d.expect_log(m, r"^downloadFile params: .*" + re.escape(url))
    data = obj(d, m, r"^downloadFile success:")
    path = data.get("tempFilePath", "")
    if data.get("statusCode") != 200 or not path.startswith("rt-temp:/"):
        raise Failed("受控样本未取得临时文件")
    d.visible(r"rt-temp:/[0-9a-f]{8}", area=(0, 0.34, 1, 0.405))
    return path


def archive(mode):
    def verify(d, _):
        token = secrets.token_hex(4)
        if mode == "zip":
            f = io.BytesIO()
            with zipfile.ZipFile(f, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("case" + token + ".txt", "QA" + token)
            data = f.getvalue()
        elif mode == "invalid":
            data = b"hello from runtime QA"
        else:
            data = base64.b64decode(
                sc.BROTLI if mode == "length" else "HxEA+I+UrEO7Oqdne135/UY8cQDhAg=="
            )
        with sc.fixture(d, "sample." + ("zip" if mode == "zip" else "br"), data) as url:
            path = fetch_fixture(d, url)
            if mode == "zip":
                sc.edit(d, 0.45, 0.41, "utf8")
                # The multiline entries field accepts a JSON string or an array.
                d.tap(0.46, 0.48)
                d.shell("input", "keycombination", 113, 29)
                d.shell("input", "text", """'"all"'""")
                d.tap(0.95, 0.31)
                m = d.button("readZipEntry")
                d.expect_log(m, r"readZipEntry params: .*" + re.escape(path))
                result = obj(d, m, r"readZipEntry success:")
                if result.get("entries") != {
                    "case" + token + ".txt": {"data": "QA" + token}
                }:
                    raise Failed("ZIP 条目名称或文本与本次测试文件不同")
                d.visible(r"readzipentrysuccess.*entries.*string[（(]10[）)]")
                return "随机 ZIP 文件名与内容匹配"
            if mode == "content":
                sc.edit(d, 0.55, 0.54, "24")
            for sync in (False, True) if mode != "invalid" else (False,):
                api = "readCompressedFile" + ("Sync" if sync else "")
                m = d.button(
                    api, area=(0.51 if sync else 0, 0.43, 1 if sync else 0.49, 0.51)
                )
                d.expect_log(m, api + r" params: .*" + re.escape(path))
                if mode == "invalid":
                    r = obj(d, m, r"readCompressedFile fail:")
                    if (
                        r.get("errCode") != 12
                        or "decompress" not in r.get("errMsg", "").lower()
                    ):
                        raise Failed("异常样本返回的错误原因或错误码与预期不同")
                    d.visible(
                        "decompress.*(?:errcode|errno).{0,5}12|(?:errcode|errno).{0,5}12.*decompress"
                    )
                else:
                    d.expect_log(m, api + r" (?:success|result|return):")
                    d.visible(
                        r"(?:byteLength|字节数|字节长度).{0,7}"
                        + ("41" if mode == "length" else "18")
                        + r"(?!\d)"
                    )
                    if mode == "content":
                        d.visible(
                            r"hex[:：]"
                            + base64.b64decode("234567892345678923456789").hex()
                        )
            return "受控样本的返回内容与预期一致"

    return verify


def cache_files(d, _):
    # Re-enter to reset the original demo's parameter toggles, then omit the
    # optional destination. A checked, empty filePath is sent as "", not absent.
    d.open_runtime("文件系统", "本地缓存文件")
    d.tap(0.94, 0.433)
    saved = []
    with sc.fixture(d, "test.txt", b"runtime-cache-fixture") as url:
        try:
            for sync in (False, True):
                fetch_fixture(d, url, cache=True)
                m = d.button(
                    "saveFileSync" if sync else "saveFile",
                    area=(0.51 if sync else 0, 0.46, 1 if sync else 0.49, 0.52),
                )
                if sync:
                    path = d.expect_log(
                        m,
                        r'''saveFileSync (?:result|return|success(?: result)?):\s*["']?((?:rt-cache|rt-user):/[A-Za-z0-9_./-]+)''',
                    )[1]
                else:
                    outcome = d.expect_log(m, r"saveFile (success|fail): (\{.*\})")
                    result = json.loads(outcome[2])
                    if outcome[1] == "fail":
                        raise Failed(
                            "临时路径已回填，原始包保存缓存返回 "
                            + str(result.get("errMsg", "未知错误")).strip()
                        )
                    path = result.get("savedFilePath", "")
                if not re.fullmatch(r"rt-cache:/[A-Za-z0-9._-]+", path):
                    raise Blocked("未返回可安全清理的独立缓存路径")
                saved.append(path)
                d.visible("rt-cache:/", area=(0, 0.51, 1, 0.60))
            m = d.button("getSavedFileList")
            for path in saved:
                d.expect_log(m, r"getSavedFileList success:.*" + re.escape(path))
        finally:
            for path in dict.fromkeys(saved):
                sc.edit(d, 0.51, 0.61, path)
                d.visible(re.escape(normalize(path[:17])), area=(0, 0.58, 1, 0.64))
                m = d.button("removeSavedFile")
                d.expect_log(m, r"removeSavedFile success:")
                m = d.button("getSavedFileList")
                data = obj(d, m, r"getSavedFileList success:")
                if any(row.get("filePath") == path for row in data.get("fileList", [])):
                    raise Failed("已删除文件仍在列表内")
    return "同步、异步保存与删除经缓存列表核对"


def storage(d, _):
    key = "qa" + secrets.token_hex(3)
    val = "v" + secrets.token_hex(3)
    sc.edit(d, 0.52, 0.235, key)
    sc.edit(d, 0.52, 0.30, val)
    m = d.button("设置", area=(0, 0.325, 0.35, 0.40))
    d.expect_log(m, r"localStorage.setItem key: " + key + r", value: " + val)
    try:
        sc.edit(d, 0.52, 0.86, key)
        m = d.button("获取", area=(0, 0.89, 0.5, 0.99))
        d.expect_log(m, r'localStorage.getItem (?:result|value):\s*"?' + val)
        d.visible(val, area=(0, 0.89, 1, 0.995))
    finally:
        sc.edit(d, 0.52, 0.57, key)
        m = d.button("移除", area=(0, 0.61, 0.5, 0.70))
        d.expect_log(m, r"localStorage.removeItem key: " + key)
        d.expect_log(m, r"localStorage.removeItem success")
    return "随机键值写入、读回、删除已核对"


def clipboard(d, _):
    m = d.button("剪切|剪贴|复制", scroll=2)
    d.expect_log(m, r"setClipboardData success:")
    m = d.button("获取", scroll=-2)
    d.expect_log(m, r"getClipboardData success: .*剪[切贴]测试内容")
    d.visible("剪[切贴]测试内容")
    return "读回 Demo 自带的测试文本"


def cancel_download(d, _):
    # Cocos uses one button per card. Only tap cancel when its state is observable.
    d.visible("文件大小受限")
    m = d.button("下载", area=(0.67, 0.54, 0.9, 0.62))
    for _ in range(4):
        rows = d.screen()
        stop = match_row(rows, "取消下载|取消", (0.48, 0.52, 1, 0.64))
        if stop:
            d.tap(stop["x"], stop["y"])
            d.expect_log(m, r"^downloadTask[.]abort")
            d.expect_log(
                m, r"^downloadFile fail: .*?(?:abort|interrupted|cancel)", timeout=12
            )
            return "下载任务中止且收到中止原因"
        if re.search(r"^downloadFile complete", d.logs(m), re.M):
            raise Blocked("下载在可见取消操作前结束；未验证中止")
    raise Blocked("原始下载卡片未呈现可确认的取消操作")


def keyboard(d, _):
    if "mInputShown=true" in d.shell("dumpsys", "input_method"):
        raise Blocked("用例开始前输入法已打开")
    rows = d.screen()
    area = (0.72, 0.10, 0.98, 0.29)
    if not all(match_row(rows, name, area) for name in ("弹出", "测试", "键盘")):
        raise Blocked("未识别弹出测试键盘按钮")
    m = d.button("测试", area=area)
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if "mInputShown=true" in d.shell("dumpsys", "input_method"):
                d.record_check("android", "PASS")
                if re.search(r"^showKeyboard (params|success):", d.logs(m), re.M):
                    d.record_check("log", "PASS")
                return "已从关闭状态触发系统输入法显示"
            time.sleep(0.10)
        raise Failed("Android 未观测到测试键盘弹出")
    finally:
        if "mInputShown=true" in d.shell("dumpsys", "input_method"):
            d.shell("input", "keyevent", 4)
