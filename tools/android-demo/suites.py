"""Each step has an observable oracle. Pages are independent setup boundaries."""

import json
import re
import time
from dataclasses import dataclass

import scenarios as sc
from advertising import ADS, FULLSCREEN, AdCase
from video_events import VideoEvents, fullscreen
from device import HOST, GAME, Blocked, Failed, match_row, normalize
from filesystem import roundtrip
from wallet import WalletRun, balance_label
from system_info import device_values, system_result


@dataclass(frozen=True)
class Step:
    name: str
    button: str
    log: str = ""
    ui: str = ""
    fn: object = None
    scroll: int = 0
    area: tuple = (0, 0.08, 1, 0.89)


@dataclass(frozen=True)
class Group:
    id: str
    route: tuple
    steps: tuple


def step(button, log="", ui="", **kwargs):
    return Step(button.split("|")[0], button, log, ui, **kwargs)


def check_battery(d, mark):
    battery = d.shell("dumpsys", "battery")
    level = re.search(r"^\s*level:\s*(\d+)", battery, re.M)
    if not level:
        raise Blocked("系统未返回电量基准")
    d.visible(r"设备电量[:：]?" + level[1] + r"[,，]")
    sync = re.search(r"^SUD\.GetBatteryInfoSync result: (.+)", d.logs(mark), re.M)
    if sync:
        try:
            value = json.loads(sync[1])
        except ValueError as exc:
            raise Blocked("同步电量日志缺少可解析的返回值") from exc
        if not isinstance(value, dict) or value.get("Level") != int(level[1]):
            d.record_check("log", "FAIL")
            raise Failed("同步电量日志与 Android 的电量不一致")
    d.record_check("android", "PASS")
    return "页面与 Android 电量一致" + ("，同步日志数值一致" if sync else "，异步完成日志已核实")


def lifecycle(d, mark):
    try:
        d.shell("input", "keyevent", "KEYCODE_HOME")
        time.sleep(0.8)
        d.shell("input", "keyevent", "KEYCODE_APP_SWITCH")
        time.sleep(0.7)
        # Android recents centers the most recent task. Verify the resulting activity.
        d.shell("input", "tap", round(d.width * 0.5), round(d.height * 0.5))
        time.sleep(0.8)
        d.guard()
        d.expect_log(mark, r"onHide event:[^\n]*\n(?:.*\n)*?onShow event:")
    finally:
        if d.activity() == d.game:
            d.runtime_home()
    return "后台和前台回调按顺序到达"


def group(key, route, *steps):
    return Group(
        key,
        (
            (route,)
            if route in ("界面/窗口", "权限/authorize")
            else tuple(route.split("/"))
        ),
        tuple(steps),
    )


def runtime():
    cases = [
        group(
            "system",
            "基础/系统",
            step("getSystemInfo", r"^getSystemInfo complete", fn=system_result("getSystemInfo")),
            step("getSystemInfoSync|getsystemInfosync", fn=system_result("getSystemInfoSync")),
            step("getDeviceInfo|getDevicelnfo", fn=system_result("getDeviceInfo")),
            step("getAppAuthorizeSetting|getAppAuthorizeSettir", fn=system_result("getAppAuthorizeSetting")),
            step("getWindowInfo", fn=system_result("getWindowInfo")),
            step("getSystemSetting", fn=system_result("getSystemSetting")),
        ),
        group(
            "performance", "基础/性能", step("执行", r"^SUD\.TriggerGC return: True$", ui="结果[:：]执行成功")
        ),
        group(
            "debug",
            "基础/调试",
            step(
                "启用调试功能",
                area=(0.30, 0.28, 0.72, 0.38),
                log=r"^setEnableDebug success", ui="发起启用开始成功",
            ),
            step("禁用调试功能", r"^SUD\.SetEnableDebug return: True, enableDebug: False$", area=(0.30, 0.46, 0.72, 0.59), ui="发起禁用开始成功"),
            step("启用调试功能", r"^setEnableDebug success", area=(0.30, 0.28, 0.72, 0.38), ui="发起启用开始成功"),
        ),
        group(
            "lifecycle",
            "基础/生命周期",
            step("绑定", r"^绑定成功$", ui="绑定成功", area=(0, 0.25, 1, 0.40)),
            step("绑定", r"^绑定成功$", ui="绑定成功", area=(0, 0.46, 1, 0.56)),
            Step("前后台回调顺序", "", fn=lifecycle),
        ),
        group(
            "error",
            "基础/应用级事件",
            step("绑定", r"^绑定成功$", ui="绑定成功", area=(0, 0.65, 1, 0.78)),
            step("模拟测试", r"^onError event:", ui="监听全局错误事件成功"),
        ),
        group(
            "window",
            "界面/窗口",
            step("监听", r"^SUD\.OnWindowResize return: True", ui="开启窗口变化监听(?!失败)"),
            Step("尺寸变化及恢复", "", fn=sc.resize),
            step("取消", r"^SUD\.OffWindowResize return: True", ui="取消窗口变化监听(?!失败)"),
        ),
        group(
            "fps",
            "渲染/帧率",
            step("设置", r"^SUD\.SetPreferredFramesPerSecond return: True, fps: \d+", fn=sc.fps_result),
        ),
        group(
            "font",
            "渲染/字体",
            step("加载字体", r"^Resources.Load Font success:.+", ui="加载字体成功|loadsuccess"),
            step("改变字体", r"^changeFontFamily success:.+", ui=r"unitytext\.font已设置", scroll=2),
            step("恢复", r"^UnityEngine.UI.Text.font reset", ui=r"unitytext\.font已恢复", scroll=1),
        ),
        group(
            "battery",
            "设备/电量",
            step("异步获取", r"^getBatteryInfo complete", fn=check_battery),
            step("同步获取", r"^SUD.GetBatteryInfoSync result: \{", fn=check_battery),
        ),
        group(
            "screen",
            "设备/屏幕",
            step("监听", r"^SUD.OnUserCaptureScreen return: True", ui="监听中|用户截屏了"),
            step("取消监听", r"^SUD.OffUserCaptureScreen return: True", ui="未监听"),
        ),
        group(
            "network-type",
            "设备/网络状态",
            step(
                "获取",
                r"^getNetworkType complete",
                ui=r"网络状态[:：](?:wifi|2g|3g|4g|5g|none|ethernet|unknown)", fn=sc.default_network,
            ),
        ),
        group(
            "vibrate",
            "设备/震动",
            step("短震动", r"^vibrateShort complete", ui="短震动成功"),
            step("长震动", r"^vibrateLong complete", ui="长震动成功"),
        ),
    ]
    for key, page, data in [
        (
            "accel",
            "加速计",
            r"x.{0,4}[:：][-+]?[\do].{0,60}y.{0,4}[:：][-+]?[\do].{0,60}z.{0,4}[:：][-+]?[\do]",
        ),
        (
            "gyro",
            "陀螺仪",
            r"x.{0,4}[:：][-+]?[\do].{0,60}y.{0,4}[:：][-+]?[\do].{0,60}z.{0,4}[:：][-+]?[\do]",
        ),
        ("motion", "方向", r"alpha.{0,8}-?\d+.{0,22}beta.{0,8}-?\d+"),
        ("compass", "罗盘", r"direction.{0,7}-?\d.{0,30}accuracy"),
    ]:
        sensor, listener = {"accel": ("Accelerometer","AccelerometerChange"),
                            "gyro": ("Gyroscope","GyroscopeChange"),
                            "motion": ("DeviceMotionListening","DeviceMotionChange"),
                            "compass": ("Compass","CompassChange")}[key]
        cases.append(
            group(
                key,
                "设备/" + page,
                step("开始监听", rf"^SUD\.Start{sensor} return: True$", ui="监听成功", scroll=2),
                step("开始获取", rf"^SUD\.On{listener} return: True$", ui=data, scroll=2),
                step("停止获取", rf"^SUD\.Off{listener} return: True$", ui="取消监听", scroll=1),
                step("停止监听", rf"^SUD\.Stop{sensor} return: True$", ui="停止成功", scroll=-2),
            )
        )
    for key, coord in [("wgs84", "wgs84"), ("gcj02", "gcj02"), ("bd09", "bd09")]:
        cases.append(
            group(
                "location-" + key,
                "位置",
                step(
                    "获取" + coord + "位置|获取" + coord + "位", fn=sc.location_result
                ),
            )
        )
    for key, btn in [
        ("location", "获取定位位置"),
        ("camera", "摄像头"),
        ("user", "获取用户信息"),
        ("album", "保存到相册"),
    ]:
        cases.append(
            group("auth-" + key, "权限/authorize", step(btn, fn=sc.auth_result))
        )
    for key, route, function in [
        ("fsm", "文件系统/fsm", roundtrip),
        ("cache", "文件系统/本地缓存文件", sc.cache_files),
        ("udp", "网络/UDP", sc.udp),
        ("download", "网络/下载", sc.download),
        ("download-events", "网络/下载", sc.download_observers),
        ("download-cancel", "网络/下载", sc.cancel_transfer(False)),
        ("upload-cancel", "网络/上传", sc.cancel_transfer(True)),
        ("upload", "网络/上传", sc.upload),
        ("upload-http", "网络/上传", sc.http_upload),
        ("upload-headers", "网络/上传", sc.app_header),
        ("upload-missing", "网络/上传", sc.network_errors),
        ("upload-timeout", "网络/上传", sc.timeout_upload),
        ("touch", "设备/触摸", sc.touch),
        ("keyboard", "设备/键盘", sc.keyboard),
        ("zip", "文件系统/Zip", sc.zip_read),
        ("brotli", "文件系统/压缩文件", sc.compressed),
        ("brotli-content", "文件系统/压缩文件", sc.compressed_content),
        ("brotli-invalid", "文件系统/压缩文件", sc.invalid_compressed),
        ("storage", "数据缓存", sc.storage),
        ("clipboard", "设备/剪贴板", sc.clipboard),
    ]:
        cases.append(group(key, route, Step(key, "", fn=function)))
    cases.append(group("exit", "基础/生命周期", Step("退出", "", fn=sc.exit_game)))
    return sorted(cases, key=lambda g: {"debug": 1, "exit": 2}.get(g.id, 0))


def open_sud(d, route):
    # The installed Open Pass example has Chinese navigation and English API names.
    for _ in range(5):
        d.guard()
        rows = d.screen()
        if match_row(rows, "API测试", (0, 0.1, 1, 0.92)) and match_row(
            rows, "商城", (0, 0.1, 1, 0.9)
        ):
            break
        back = next((r for r in rows if "返回" in r["text"] and r["y"] > 0.70), None)
        if not back:
            # Settings and business pages also use a single top-left back arrow.
            back = match_row(rows, "←|返回|<|＜|‹|〈|个", (0, 0.015, 0.25, 0.16))
        if not back and any(
            normalize(r["text"]) in {"商城", "游戏中心", "个人信息", "广告中心", "设置"}
            and r["y"] < 0.11
            for r in rows
        ):
            d.tap(0.075, 0.058)
            time.sleep(0.5)
            continue
        if not back:
            raise Blocked("未找到 Open Pass 首页或返回按钮")
        d.tap(back["x"], back["y"])
        time.sleep(0.4)
    else:
        raise Blocked("无法返回 Open Pass 首页")
    mark = None
    for button in route:
        mark = d.button(button, scroll=5, section=(0.64, 0.31))
        time.sleep(0.4)
    return mark


def sud_wallet():
    flow = WalletRun()
    return [group(
        "virtual-pay", "个人信息/虚拟支付",
        Step("赠送 100 币", "", fn=flow.present),
        Step("扣 3 币", "", fn=flow.deduct),
        Step("退回本轮 3 币", "", fn=flow.refund),
    )]


def sud():
    result = []
    for key, btn, api in [
        ("app-info", "getAppBaseInfo|getAppBaselnfo", "getAppBaseInfo"),
        ("zone", "getZoneId|getZoneld", "getZoneId"),
        ("container", "getContainerInfo|getContainerlnfo", "getContainerInfo"),
        ("brightness", "getScreenBrightness", "getScreenBrightness"),
    ]:
        result.append(group(key, "API测试/基础", step(btn, fn=sud_response(api))))
    for key, btn, api in [
        ("toast", "showToast", "showToast"),
        (
            "menu-bounds",
            "getMenuButtonBoundingClientRect",
            "getMenuButtonBoundingClientRect",
        ),
    ]:
        result.append(
            group(key, "API测试/界面", step(btn, fn=sud_response(api), scroll=2))
        )
    for key, btn, api in [
        ("loading", "showLoadig|showLoading", "showLoading"),
        ("hide-loading", "hideLoadig|hideLoading", "hideLoading"),
        ("hide-toast", "hideToast", "hideToast"),
    ]:
        result.append(
            group(
                key,
                "API测试/界面",
                step(btn, log=rf"^\[OpenPass API\] sud\.{api} => {api} 成功", ui=api.lower()+"成功", scroll=3),
            )
        )
    result.append(
        group(
            "action-sheet",
            "API测试/界面",
            step("showActionSheet", fn=sc.sheet_option("B"), scroll=3),
        )
    )
    result.append(
        group("modal", "API测试/界面", step("showModal", fn=sc.modal_choice("取消"), scroll=3))
    )
    result.extend(
        [
            group(
                "catalog",
                "商城",
                Step("商品目录", "", log=r"^\[OpenPass UI\] 首页导航 \S+ -> GoodsPage$", ui=r"商品|钻石|购买"),
            ),
            group(
                "query-order",
                "商城",
                step(
                    "查询订单|查询讠|查询订|查询识",
                    fn=sc.order_result,
                    area=(0.65, 0.81, 0.83, 0.92),
                ),
            ),
            group(
                "games",
                "游戏",
                Step("游戏中心", "", log=r"^\[OpenPass UI\] 首页导航 \S+ -> GameCenterPage$", ui=r"俄罗斯方块.*消消乐"),
            ),
            group(
                "profile",
                "个人信息",
                Step("账户资料页", "", log=r"^\[OpenPass UI\] 首页导航 \S+ -> ProfilePage$", ui=r"openid|账户信息|基础信息"),
            ),
            group(
                "balance",
                "个人信息/虚拟支付",
                step(
                    "查询余额", fn=balance_label
                ),
            ),
            group(
                "ad",
                "广告",
                Step("广告实例面板", "", log=r"^\[OpenPass UI\] 首页导航 \S+ -> AdPage$", ui=r"banner|实例状态"),
            ),
            group(
                "video",
                "API测试/video",
                step(
                    "创建视频",
                    r"^\[OpenPass API\] sud.createVideo => 视频实例已创建", ui=r"视频实例已创建|视频事件[:：](?:loadeddata|loadedmetadata|canplay|durationchange)",
                    scroll=3,
                ),
                step(
                    "速率1.5",
                    r"^\[OpenPass API\] video.setPlaybackRate => 播放速率已设为 1.5", ui=r"播放速率已设为1[.]5|视频事件[:：]ratechange",
                    scroll=3,
                ),
                step(
                    "播放", r"^\[OpenPass API\] video.play => 视频已开始播放", ui=r"视频已开始播放|视频事件[:：](?:playing|play|timeupdate)", scroll=4
                ),
                step("暂停", r"^\[OpenPass API\] video.pause => 视频已暂停", ui=r"视频已暂停|视频事件[:：]pause", scroll=4),
                step(
                    "销毁",
                    r"^\[OpenPass API\] video.destroy => 视频实例已销毁", ui=r"视频实例已销毁|视频事件[:：]destroy",
                    scroll=4,
                ),
            ),
        ]
    )
    result.extend(
        [
            group(
                "device-brightness",
                "API测试/设备",
                Step("设置和读回亮度", "", fn=sc.screen_brightness),
            ),
            group(
                "keep-screen-on",
                "API测试/设备",
                step(
                    "setKeepScreenOn",
                    r"^\[OpenPass API\] sud.setKeepScreenOn => setKeepScreenOn 成功", ui="setkeepscreenon成功",
                ),
            ),

        ]
    )
    for key, title in ADS.items():
        ad = AdCase(key)
        cases = [Step("创建并自动展示", "", fn=ad.create)]
        if key in FULLSCREEN:
            cases.append(Step("关闭并核对回调", "", fn=ad.close))
        hide_state = "不支持 hide" if key in FULLSCREEN else "广告已隐藏"
        cases.extend([
            Step("隐藏或核对接口限制", "", fn=ad.action("隐藏广告", "hide", hide_state)),
            Step("重新展示", "", fn=ad.action("显示广告", "show", "广告已显示")),
        ])
        if key in FULLSCREEN:
            cases.append(Step("再次关闭并核对回调", "", fn=ad.close))
        cases.append(Step("销毁实例", "", fn=ad.action("销毁广告", "destroy", "广告已销毁")))
        result.append(group("banner" if key == "banner" else "ad-" + key, "广告", *cases))
    rewarded = AdCase("rewardedVideo")
    result.append(group("ad-reward-completion", "广告",
                        Step("新建激励视频并展示", "", fn=rewarded.create),
                        Step("等待播放完成并核对奖励标记", "", fn=rewarded.close_rewarded),
                        Step("销毁实例", "", fn=rewarded.action("销毁广告", "destroy", "广告已销毁"))))
    events = [
        "Abort",
        "Canplay",
        "DurationChange",
        "Ended",
        "Error",
        "LoadStart",
        "LoadedMetadata",
        "LoadedData",
        "Play",
        "Playing",
        "Pause",
        "Progress",
        "RateChange",
        "Resize",
        "Seeking",
        "Seeked",
        "TimeUpdate",
        "VolumeChange",
        "Waiting",
        "Destroy",
    ]
    changes = [
        step(
            "创建视频", r"^\[OpenPass API\] sud.createVideo => 视频实例已创建", ui=r"视频实例已创建|视频事件[:：](?:loadeddata|loadedmetadata|canplay|durationchange)", scroll=3
        )
    ]
    for event in events:
        for prefix, state in [("on", "已注册"), ("off", "已取消")]:
            button = prefix + event
            changes.append(
                step(
                    button,
                    rf"^\[OpenPass API\] video\.{button} => {button} 监听{state}",
                    ui=button.lower()+"监听"+state,
                    scroll=12,
                    area=(0.04, 0.37, 0.7, 0.83),
                )
            )
    changes.append(
        step("销毁", r"^\[OpenPass API\] video.destroy => 视频实例已销毁", ui=r"视频实例已销毁|视频事件[:：]destroy", scroll=-16)
    )
    result.append(group("video-listeners", "API测试/video", *changes))
    flow = VideoEvents([item.name for item in changes])
    playback_events = ("Play", "Playing", "Pause", "RateChange", "TimeUpdate")
    actions = [Step("创建本轮播放器", "", fn=flow.create)]
    for event in ("LoadStart", "LoadedMetadata", "LoadedData"):
        actions.append(Step("创建后的 " + event, "", fn=flow.observe(event, "create")))
    actions.append(Step("注册播放事件", "", fn=flow.listen("on", playback_events)))
    for key, btn, api, value, received in [
        ("rate", "速率3", "setPlaybackRate", "播放速率已设为 3", ("RateChange",)),
        ("play", "播放", "play", "视频已开始播放", ("Play", "Playing", "TimeUpdate")),
        ("pause", "暂停", "pause", "视频已暂停", ("Pause",)),
    ]:
        actions.append(Step(btn + "并核对执行结果", "", fn=flow.stimulus(key, btn, api, value)))
        for event in received:
            actions.append(Step("实际触发 " + event, "", fn=flow.observe(event, key)))
    actions.append(Step("取消播放事件", "", fn=flow.listen("off", playback_events)))
    for key, btn, api, value in [
        ("off-rate", "速率1", "setPlaybackRate", "播放速率已设为 1"),
        ("off-play", "播放", "play", "视频已开始播放"),
        ("off-pause", "暂停", "pause", "视频已暂停"),
    ]:
        actions.append(Step("取消后" + btn, "", fn=flow.stimulus(key, btn, api, value)))
    actions.append(Step("核对取消后的事件日志", "", fn=flow.silence))
    actions.append(step("销毁", r"^\[OpenPass API\] video.destroy => 视频实例已销毁", ui="视频实例已销毁", scroll=-20))
    result.append(group("video-events", "API测试/video", *actions))
    buttons = [item.name for item in changes]
    life = VideoEvents(buttons)
    ending = [
        Step("创建本轮播放器", "", fn=life.create),
        Step("注册后续片源事件", "", fn=life.listen("on", ("Canplay", "DurationChange", "Progress"))),
        Step("切换三倍速", "", fn=life.stimulus("fast", "速率3", "setPlaybackRate", "播放速率已设为 3")),
        Step("播放测试片", "", fn=life.stimulus("long-play", "播放", "play", "视频已开始播放")),
        Step("播放至结束并自动切换片源", "", fn=life.end),
    ]
    for event in ("Canplay", "DurationChange", "Progress"):
        ending.append(Step("播放期间实际触发 " + event, "", fn=life.observe(event, "long-play")))
    ending.append(changes[-1])
    result.append(group("video-ended", "API测试/video", *ending))
    for direction in (0, 90, -90):
        result.append(group("video-fullscreen-" + str(direction), "API测试/video",
                            changes[0], Step("进入并退出全屏 " + str(direction), "",
                                             fn=fullscreen(direction, buttons)), changes[-1]))

    for option in ("A", "C", "取消"):
        group_id = "action-sheet-" + {"A": "first", "C": "last", "取消": "cancel"}[option]
        result.append(group(group_id, "API测试/界面",
                            step("showActionSheet", fn=sc.sheet_option(option), scroll=3)))
    result.append(group("modal-confirm", "API测试/界面", step("showModal", fn=sc.modal_choice("确定"), scroll=3)))
    for scope in ["userInfo", "userLocation", "writePhotosAlbum", "camera"]:
        label = "scope." + scope
        result.append(
            group(
                "scope-" + scope,
                "API测试/scope",
                step(
                    label + "|" + label.replace("Info", "lnfo"),
                    fn=sc.scoped_permission(label),
                    scroll=3,
                ),
            )
        )
    result.extend(sud_wallet())
    return result


def sud_response(api):
    def verify(d, mark):
        pattern = r"^\[OpenPass API\] sud\." + re.escape(api) + r" => (.+)"
        value = d.expect_log(mark, pattern)[1].strip()
        if re.search(r"失败|异常|未配置|不可用|error|fail|^null$", value, re.I):
            d.record_check("log","FAIL")
            raise Failed(api + " 返回失败或空值")
        expected = {
            "getContainerInfo": r"containerWidth:\s*[1-9]\d*",
            "getAppBaseInfo": r"SDKVersion:\s*v?\d+(?:\.\d+)+",
            "getZoneId": r"zoneId:\s*[a-zA-Z0-9_-]+",
            "getScreenBrightness": r"当前屏幕亮度[:：]\s*(?:0(?:\.\d+)?|1(?:\.0+)?)$",
            "showToast": r"showToast 成功",
            "getMenuButtonBoundingClientRect": r"width:\s*[1-9]\d*(?:\.\d+)?, height:\s*[1-9]",
        }
        match = re.search(expected[api], value, re.I)
        if not match:
            d.record_check("log","FAIL")
            raise Failed(api + " 缺少返回")
        logged = match[0]
        # The status bar shows the same result as the callback. For compact
        # controls the first labelled value is enough to identify the result.
        first = logged.split(",")[0].rstrip("。；")
        screen_pattern = re.escape(normalize(first))
        if api == "getZoneId":
            screen_pattern = screen_pattern.replace("zoneid", "zone[il]d", 1)
        d.visible(screen_pattern, area=(0, 0.06, 1, 0.70))
        if api == "getAppBaseInfo":
            info = d.shell("dumpsys", "package", HOST)
            installed = re.search(r"^\s*versionName=(\S+)", info, re.M)
            language = device_values(d, ("language",)).get("language")
            if not installed or not language:
                raise Blocked("手机未返回宿主版本或应用语言")
            for field, expected_value in (("version", installed[1]), ("language", language.replace("_", "-"))):
                expr = (r"(?<!sdk)" + field + r":\s*" + re.escape(expected_value) + r"(?=\s*(?:theme:|version:|$))")
                if not re.search(expr, value, re.I):
                    d.record_check("android", "FAIL")
                    raise Failed(field + " 回调值与手机不一致，手机为 " + expected_value)
                d.visible(re.escape(normalize(field + ":" + expected_value)), area=(0, .035, 1, .70))
                d.observation("android", field + "=" + expected_value)
            d.record_check("android", "PASS")
        if api in ("getContainerInfo", "getMenuButtonBoundingClientRect"):
            keys = (("containerWidth", "containerHeight") if api == "getContainerInfo"
                    else ("width", "height", "top", "bottom", "left", "right"))
            numeric = {}
            for key in keys:
                part = re.search(re.escape(key) + r":\s*(-?\d+(?:\.\d+)?)", value, re.I)
                if part is None:
                    d.record_check("log", "FAIL")
                    raise Failed("返回值缺少 " + key)
                numeric[key] = float(part[1])
                # OCR may omit a decimal zero or render a colon as a full-width colon.
                num = re.escape(str(numeric[key]).removesuffix(".0"))
                d.visible(re.escape(normalize(key)) + r"[:：]" + num + r"(?:\.0+)?(?![\d.])", area=(0, .05, 1, .72))
            d.observation("log", ", ".join(k + "=" + str(v) for k, v in numeric.items()))
            if api == "getMenuButtonBoundingClientRect":
                if (abs(numeric["right"] - numeric["left"] - numeric["width"]) > 1
                        or abs(numeric["bottom"] - numeric["top"] - numeric["height"]) > 1):
                    d.record_check("log", "FAIL")
                    raise Failed("菜单位置信息的坐标差与宽高不一致")
        return "C# 回调中的结果已在页面状态栏核实"

    return verify
