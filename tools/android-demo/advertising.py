"""Verify the specific ad instance through its UI controls and fresh C# callbacks."""

import json
import re
import time

from device import Blocked, Failed, HOST, Skipped, normalize

# Titles are the section headers in the Demo's advertising page.
ADS = {
    "banner": "Banner",
    "interstitial": "Interstitial",
    "rewardedVideo": "RewardedVideo",
    "custom": "CustomAd",
    "gameBanner": "互推盒子横幅广告",
    "gamePortal": "互推盒子九宫格广告",
    "gameDrawer": "互推盒子抽屉广告",
}
FULLSCREEN = {"interstitial", "rewardedVideo", "gamePortal"}
STATUS_AREA = (0, 0.045, 1, 0.22)


def locate_control(rows, key, label):
    order = list(ADS)
    titles = {normalize(title): i for i, title in enumerate(ADS.values())}
    titles["rewardedvide"] = order.index(
        "rewardedVideo"
    )  # Clipped title on narrow screens.
    headings = [
        (titles[normalize(r["text"])], r["y"])
        for r in rows
        if 0.32 < r["x"] < 0.68
        and 0.13 < r["y"] < 0.843
        and normalize(r["text"]) in titles
    ]
    target = order.index(key)
    here = [y for i, y in headings if i == target]
    if len(here) > 1:
        raise Blocked("广告分区标题重复：" + ADS[key])
    if not here:
        return None, -1 if headings and target < min(i for i, _ in headings) else 1
    y = here[0]
    bottom = min([0.837, y + 0.198] + [h for _, h in headings if h > y])
    # The left column holds create/show and the right holds hide/destroy.
    left = label in ("创建广告", "显示广告")
    found = [
        r
        for r in rows
        if y < r["y"] < bottom
        and (0.12 < r["x"] < 0.44 if left else 0.56 < r["x"] < 0.89)
        and re.fullmatch(r"[^\w\u4e00-\u9fff]{0,4}" + label, normalize(r["text"]))
    ]
    if len(found) > 1:
        raise Blocked("同一广告区内按钮重名：" + label)
    return (found[0] if found else None), 1


class AdCase:
    def __init__(self, key):
        self.key = key
        self.create_api = "sud.create" + key[0].upper() + key[1:] + "Ad"
        self.started = False
        self.show_mark = None
        self.closed = False
        self.needs_reload = False

    def press(self, d, label):
        previous = None
        repeats = 0
        for _ in range(16):
            rows = d.screen()
            r, direction = locate_control(rows, self.key, label)
            if r:
                mark = d.mark()
                d.tap(r["x"], r["y"])
                return mark
            layout = tuple(
                sorted(
                    (normalize(row["text"]), round(row["y"], 2))
                    for row in rows
                    if 0.495 < row["y"] < 0.84 and 0.12 < row["x"] < 0.89
                )
            )
            repeats = repeats + 1 if layout and (layout, direction) == previous else 0
            if repeats >= 2:
                labels = {
                    normalize(row["text"]) for row in rows if 0.49 < row["y"] < 0.84
                }
                if (
                    self.key in {"custom", "gameBanner", "gamePortal", "gameDrawer"}
                    and labels.intersection({"rewardedvideo", "rewardedvide"})
                    and locate_control(rows, "rewardedVideo", "销毁广告")[0] is not None
                ):
                    raise Skipped(
                        "当前 Demo 的广告列表止于 RewardedVideo，未开放 "
                        + ADS[self.key]
                    )
                break
            previous = layout, direction
            d.swipe(direction, section=(0.72, 0.55))
        raise Blocked("屏幕可滚动区域未提供 " + ADS[self.key] + " / " + label)

    def result(self, d, mark, api, expected, wait=8):
        prefix = r"^\[OpenPass API\] " + re.escape(api) + " => "
        errors = (
            r"(?:"
            + re.escape(self.key)
            + r" 广告加载失败|当前环境不支持广告|当前游戏 .*未配置广告位|异步调用失败|请先创建广告实例)[^\n]*"
        )
        try:
            match = d.expect_log(
                mark,
                prefix
                + "("
                + re.escape(self.key + " " + expected)
                + "|"
                + errors
                + ")",
                timeout=wait,
                record=False,
            )
        except (Failed, Blocked) as exc:
            d.record_check("log", "FAIL" if isinstance(exc, Failed) else "BLOCKED")
            raise
        value = match[1]
        if self.key == "interstitial" and api == "ad.show" and self.closed and value.startswith("异步调用失败:"):
            try:
                error = json.loads(value.split(":", 1)[1])
            except ValueError:
                error = None
            if (isinstance(error, dict) and error.get("errCode") == -21001
                    and "ad is not ready" in str(error.get("errMsg", "")).lower()):
                d.visible(r"(?:-21001|adisnotready)", area=STATUS_AREA)
                d.record_check("log", "PASS")
                d.observation("log", "ad.show => -21001，插屏已关闭，再展示前需重新加载")
                self.needs_reload = True
                return "插屏已关闭，再展示前需重新加载（-21001）"
        if value != self.key + " " + expected:
            env = re.search(r"no fill|未配置广告位|当前环境不支持广告", value, re.I)
            status = "BLOCKED" if env else "FAIL"
            d.record_check("log", status)
            # The status text wraps on small screens. Match the stable error prefix.
            error_text = value.split(":")[0].split("：")[0]
            if self.key + " 广告加载失败" in value:
                error_text = self.key + " 广告加载失败"
            d.visible(re.escape(normalize(error_text)), area=STATUS_AREA)
            raise (Blocked if env else Failed)(
                ADS[self.key] + "：" + (env[0] if env else value[:140])
            )
        d.record_check("log", "PASS")
        d.observation("log", api + " => " + value)
        return value

    def verify_screen(self, d, status):
        d.visible(re.escape(normalize(self.key + " " + status)), area=STATUS_AREA)

    def create(self, d, _):
        mark = self.press(d, "创建广告")
        self.started, self.show_mark = True, mark
        self.closed, self.needs_reload = False, False
        self.result(d, mark, self.create_api, "广告已显示", wait=35)
        if self.key not in FULLSCREEN:
            self.verify_screen(d, "广告已显示")
        return self.key + " 创建后自动展示成功"

    def close_rewarded(self, d, mark):
        return self.close(d, mark, expect_reward=True)

    def close(self, d, _, expect_reward=False):
        if self.needs_reload:
            raise Skipped("插屏未再次展示，第二次关闭回调不适用")
        if self.show_mark is None:
            raise Blocked("缺少本实例的展示记录")
        pattern = (
            r"^\[OpenPass API\] "
            + re.escape(self.create_api + " => " + self.key + " 广告已关闭")
            + r"(，获得奖励)?$"
        )
        start = time.monotonic()
        deadline = start + (100 if expect_reward else 55)
        pressed = False
        while time.monotonic() < deadline:
            event = re.search(pattern, d.logs(self.show_mark), re.M)
            if event:
                d.record_check("log", "PASS")
                d.guard()
                d.visible(r"广告中心|广告实例信息", area=(0, 0.045, 1, 0.86))
                status = event[0].split(" => ", 1)[1]
                d.observation("log", status)
                if expect_reward and not event[1]:
                    d.record_check("log", "FAIL")
                    raise Failed("激励视频已关闭，回调未报告获得奖励")
                self.closed = True
                return status
            activity = d.activity()
            if activity.split("/")[0] != HOST:
                raise Blocked("展示广告后切换到其他应用")
            rows = d.screen()
            # A visible close control on the ad surface is required; the OS status bar is excluded.
            choices = [
                r
                for r in rows
                if 0.045 < r["y"] < 0.55
                and normalize(r["text"])
                in {"关闭广告", "关闭", "跳过广告", "close", "closead", "skip", "跳过"}
            ]
            reward_ready = (
                not expect_reward
                or time.monotonic() - start >= 60
                or any(
                    "已获得奖励" in r["text"] or "奖励已获得" in r["text"] for r in rows
                )
            )
            if len(choices) == 1 and not pressed and reward_ready:
                d.tap(choices[0]["x"], choices[0]["y"], activity)
                pressed = True
            time.sleep(0.45)
        raise Blocked("未取得可核实的广告关闭按钮或该实例的关闭回调")

    def action(self, label, api, status):
        def run(d, _):
            if not self.started:
                raise Blocked("本轮未创建该广告实例")
            mark = self.press(d, label)
            if api == "show":
                self.show_mark = mark
            result = self.result(d, mark, "ad." + api, status)
            if api == "show" and not self.needs_reload:
                self.closed = False
            if not (api == "show" and self.key in FULLSCREEN):
                self.verify_screen(d, status)
            return result

        return run
