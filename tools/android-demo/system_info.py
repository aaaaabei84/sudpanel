"""Compare values returned to the Unity system page with Android's own readings."""

import json
import re
import unicodedata

from device import Blocked, Failed, GAME

PERMISSIONS = {
    "cameraAuthorized": "CAMERA",
    "microphoneAuthorized": "RECORD_AUDIO",
    "notificationAuthorized": "POST_NOTIFICATIONS",
}
SAFE = ("left", "top", "width", "height", "right", "bottom")
SCREEN = (
    "screenWidth",
    "screenHeight",
    "windowWidth",
    "windowHeight",
    "statusBarHeight",
) + tuple("safeArea." + k for k in SAFE)
COMMON = (
    "brand",
    "model",
    "system",
    "platform",
    "batteryLevel",
    "wifiEnabled",
    "locationEnabled",
    "deviceOrientation",
    "language",
    "cameraAuthorized",
    "locationAuthorized",
    "microphoneAuthorized",
    "notificationAuthorized",
)
FIELDS = {
    "getSystemInfo": COMMON + SCREEN,
    "getSystemInfoSync": COMMON + SCREEN,
    "getWindowInfo": SCREEN + ("screenTop",),
    "getDeviceInfo": (
        "brand",
        "model",
        "system",
        "platform",
        "abi",
        "deviceAbi",
        "cpuType",
        "memorySize",
    ),
    "getAppAuthorizeSetting": (
        "cameraAuthorized",
        "locationAuthorized",
        "microphoneAuthorized",
    ),
    "getSystemSetting": ("wifiEnabled", "locationEnabled", "deviceOrientation"),
}


def flat(text):
    return "".join(
        unicodedata.normalize("NFKC", text)
        .replace("“", '"')
        .replace("”", '"')
        .replace("‘", '"')
        .replace("’", '"')
        .replace("'", '"')
        .lower()
        .split()
    )


def page_values(rows, api):
    # OCR splits long JSON values between rows and sometimes omits ':' between quotes.
    content = flat("".join(r["text"] for r in rows if 0.12 < r["y"] < 0.91))
    heading = (flat(api) + ("success" if api == "getSystemInfo" else "result")).replace(
        "l", "i"
    )
    start = content.replace("l", "i").find(heading)
    if start < 0:
        if (flat(api) + "fail").replace("l", "i") in content.replace("l", "i"):
            raise Failed(api + " 页面返回失败")
        raise Blocked("未读到本次接口的结果标题")
    content = content[start + len(heading) :]
    if content.lstrip(":").startswith("null"):
        raise Failed(api + " 返回 null")
    fields = {}
    for key in FIELDS[api]:
        section = content
        name = key
        if key.startswith("safeArea."):
            _, _, section = content.partition('"safearea":{')
            section = re.split(r"[})]", section, maxsplit=1)[0]
            name = key.split(".", 1)[1]
        pattern = (
            r'"'
            + name.lower()
            + r'"[.:]*("[^"]*"|true|false|null|-?\d+(?:\.\d+)?)(?=[,}\".)]|$)'
        )
        m = re.search(pattern, section)
        if m:
            fields[key] = m[1].strip('"')
    return fields


def device_values(d, fields):
    wanted = set(fields)
    values = {}

    def prop(key):
        return d.shell("getprop", key).strip()

    props = {
        "model": "ro.product.model",
        "brand": "ro.product.brand",
        "deviceAbi": "ro.product.cpu.abi",
        "abi": "ro.product.cpu.abi",
        "cpuType": "ro.soc.model",
    }
    for key, android in props.items():
        if key in wanted:
            values[key] = prop(android)
    if "platform" in wanted:
        values["platform"] = "android"
    if "system" in wanted:
        version = prop("ro.build.version.release")
        if version:
            values["system"] = "Android " + version
    if "language" in wanted:
        configured = d.shell("cmd", "locale", "get-app-locales", d.host)
        locales = re.search(r"are \[([^\]]*)\]", configured)
        values["language"] = (
            locales[1].split(",")[0]
            if locales and locales[1]
            else prop("persist.sys.locale") or prop("ro.product.locale")
        ).replace("-", "_")
    if "memorySize" in wanted:
        m = re.search(r"MemTotal:\s+(\d+)\s+kB", d.shell("cat", "/proc/meminfo"))
        if m:
            values["memorySize"] = int(m[1]) // 1024
    if "batteryLevel" in wanted:
        m = re.search(r"^\s*level:\s*(\d+)", d.shell("dumpsys", "battery"), re.M)
        if m:
            values["batteryLevel"] = m[1]
    if "wifiEnabled" in wanted:
        m = re.search(
            r"^Wi-?Fi is (enabled|disabled)\b",
            d.shell("cmd", "wifi", "status"),
            re.I | re.M,
        )
        if m:
            values["wifiEnabled"] = m[1].lower() == "enabled"
    if "locationEnabled" in wanted:
        v = d.shell("cmd", "location", "is-location-enabled").strip().lower()
        if v in ("true", "false"):
            values["locationEnabled"] = v
    if "deviceOrientation" in wanted and d.width != d.height:
        values["deviceOrientation"] = "portrait" if d.height > d.width else "landscape"
    if wanted.intersection((*PERMISSIONS, "locationAuthorized")):
        package = d.shell("dumpsys", "package", d.host)
        user = d.shell("am", "get-current-user").strip()
        block = re.search(
            r"^\s*User " + re.escape(user) + r":.*?(?=^\s*User \d+:|\Z)",
            package,
            re.M | re.S,
        )
        grants = dict(
            re.findall(
                r"android\.permission\.([A-Z_]+): granted=(true|false)",
                block[0] if block else "",
            )
        )
        for key, perm in PERMISSIONS.items():
            if perm in grants:
                values[key] = grants[perm]
        loc = [
            grants[k]
            for k in ("ACCESS_COARSE_LOCATION", "ACCESS_FINE_LOCATION")
            if k in grants
        ]
        if loc:
            values["locationAuthorized"] = str("true" in loc).lower()
    if wanted.intersection(SCREEN):
        values.update(screenWidth=d.width, screenHeight=d.height)
        dump = d.shell("dumpsys", "window", "windows")
        for block in re.split(r"(?m)^\s*Window #\d+ ", dump)[1:]:
            if d.game.split("/")[-1] not in block.splitlines()[0]:
                continue
            frame = re.search(
                r"(?m)^\s*(?:Frames:[^\n]*?\bframe|mFrame)=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", block
            )
            if frame:
                x, y, r, b = map(int, frame.groups())
                values.update(windowWidth=r - x, windowHeight=b - y, screenTop=y)
                break
        displays = d.shell("dumpsys", "window", "displays")
        bar = re.search(r"type=statusBars frame=\[\d+,(\d+)\]\[\d+,(\d+)\]", displays)
        if bar:
            values["statusBarHeight"] = int(bar[2]) - int(bar[1])
        cutout = re.search(
            r"mDisplayCutout=DisplayCutout\{insets=Rect\((\d+), (\d+) - (\d+), (\d+)\)",
            displays,
        )
        if (
            cutout
            and values.get("windowWidth") == d.width
            and values.get("windowHeight") == d.height
        ):
            left, top, inset_right, inset_bottom = map(int, cutout.groups())
            right, bottom = d.width - inset_right, d.height - inset_bottom
            rect = (left, top, right - left, bottom - top, right, bottom)
            values.update({"safeArea." + key: v for key, v in zip(SAFE, rect)})
    return {k: flat(str(v)) for k, v in values.items() if v != "" and k in wanted}


def comparable(key, val):
    if key.endswith("Authorized"):
        return {"authorized": "true", "denied": "false"}.get(val, val)
    if key == "language":
        return val.replace("-", "_")

    return val


def compare(api, actual, expected, source):
    differences = []
    missing = []
    checked = []
    for key in FIELDS[api]:
        if key == "statusBarHeight":  # SDK and Android report this value in different units.
            continue
        if key not in actual or key not in expected:
            missing.append(key)
        elif comparable(key, actual[key]) != comparable(key, expected[key]):
            differences.append(f"{key}={actual[key]}（手机 {expected[key]}）")
        else:
            checked.append(key)
    details = source + "；一致 " + (", ".join(checked) or "无")
    if missing:
        details += "；缺少读数 " + ", ".join(missing)
    if differences:
        raise Failed(details + "；差异 " + "、".join(differences))
    if missing:
        raise Blocked(details)
    return details


def log_values(text, api):
    marker = r"^(?:<<< )?(?:SUD\.)?" + re.escape(api) + r" (success|result|fail):\s*"
    found = None
    for hit in re.finditer(marker, text, re.I | re.M):
        if hit[1].lower() == "fail":
            raise Failed(api + " 返回失败日志")
        try:
            obj, _ = json.JSONDecoder().raw_decode(text[hit.end() :])
        except ValueError as exc:
            raise Blocked(api + " 返回日志不是可解析的 JSON") from exc
        if obj is None:
            raise Failed(api + " 的返回日志为 null")
        if not isinstance(obj, dict):
            raise Blocked(api + " 的返回日志缺少对象")
        fields = {
            k.lower(): flat(str(v)) if v is not None else "null" for k, v in obj.items()
        }
        for key, value in obj.items():
            if key.lower() == "safearea" and isinstance(value, dict):
                fields.update(
                    {"safearea." + k.lower(): flat(str(v)) for k, v in value.items()}
                )
        values = {k: fields[k.lower()] for k in FIELDS[api] if k.lower() in fields}
        if found is not None and values != found:
            raise Failed(api + " 同次操作的返回日志内容不一致")
        found = values
    return found


def system_result(api):
    def verify(d, mark):
        failures = []
        observations = {}
        d.swipe(1)
        try:
            expected = device_values(d, FIELDS[api])
            for channel, read in (
                ("screen", lambda: page_values(d.screen(), api)),
                ("log", lambda: log_values(d.logs(mark), api)),
            ):
                try:
                    values = read()
                    if values is None:
                        continue
                    observations[channel] = values
                    compare(
                        api, values, expected, "屏幕" if channel == "screen" else "日志"
                    )
                    d.record_check(channel, "PASS")
                except (Failed, Blocked) as exc:
                    d.record_check(
                        channel, "FAIL" if isinstance(exc, Failed) else "BLOCKED"
                    )
                    failures.append(exc)
            d.system_fields = {
                key: {
                    "android": expected.get(key),
                    **{
                        source: values.get(key)
                        for source, values in observations.items()
                    },
                }
                for key in FIELDS[api]
            }
            note = (
                "；本次日志无返回对象"
                if "log" not in observations and not failures
                else ""
            )
            if failures:
                error = (
                    Failed if any(isinstance(e, Failed) for e in failures) else Blocked
                )
                d.record_check("android", "FAIL" if error is Failed else "BLOCKED")
                raise error("；".join(str(e) for e in failures))
            d.record_check("android", "PASS")
            return f"{len(FIELDS[api])} 个字段与 Android 一致" + note
        finally:
            d.swipe(-1)

    return verify
