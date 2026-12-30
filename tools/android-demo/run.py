#!/usr/bin/env python3
"""SudPanel Android Demo command-line entry point."""

import argparse
import datetime
import json
import shutil
import signal
import sys
import tempfile
import time
from contextlib import suppress
from pathlib import Path

from device import GAME, LOBBY, Blocked, Device, Disconnected, Failed, Skipped
from scenarios import one_time_permission, video_control
from suites import open_sud, runtime, sud, sud_wallet


def save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(path)


def launch(d, suite, entry):
    first = suite == "runtime" and getattr(d, "first_recent", False)
    if suite == "runtime" and not entry and not first:
        d.bind_runtime_home()
        return
    one_time_permission(d)
    if (first or (suite == "sud" and entry)) and d.activity() == GAME:
        # Equivalent-looking Cocos and Unity examples can coexist. Select the named package.
        d.guard()
        d.shell("input", "keyevent", "KEYCODE_BACK")
        time.sleep(0.8)
    if not first and d.activity() == GAME:
        try:
            if suite == "runtime":
                d.runtime_home()
            else:
                open_sud(d, ())
            return
        except Blocked:
            if not entry:
                raise
            d.guard()
            d.shell("input", "keyevent", "KEYCODE_BACK")
            time.sleep(0.8)
    if d.activity() != LOBBY or not (entry or first):
        raise Blocked(
            "打开目标 Demo 首页，或在 测试宿主 首页使用 --entry 指定游戏名称"
        )
    if first:
        d.open_first_recent()
    else:
        d.button(entry, activity=LOBBY)
    for _ in range(15):
        if d.activity() == GAME:
            try:
                if suite == "runtime":
                    d.runtime_home()
                else:
                    open_sud(d, ())
                return
            except Blocked:
                pass
        time.sleep(0.6)
    raise Blocked("目标 Demo 首页未就绪")


def prove_sud(d):
    open_sud(d, ())
    console = next(
        (r for r in d.screen() if r["text"].lower() == "vconsole" and r["y"] > 0.75),
        None,
    )
    if console:
        d.guard()
        d.shell(
            "input",
            "swipe",
            round(d.width * console["x"]),
            round(d.height * console["y"]),
            round(d.width * 0.88),
            round(d.height * 0.22),
            650,
        )
        time.sleep(0.3)
    mark = d.mark()
    d.button("API测试")
    d.expect_log(mark, r"^\[OpenPass UI\] 首页导航 apiTestBtn2? -> ApitestPage")
    open_sud(d, ())


def navigate(d, suite, route, entry):
    def open_page():
        if suite == "runtime":
            d.open_runtime(*route)
        else:
            return open_sud(d, route)

    try:
        return open_page()
    except Blocked:
        activity = d.activity()
        if not (entry or getattr(d, "first_recent", False)) or activity not in (GAME, LOBBY):
            raise
        # The native Back button exits even when the Unity back button is clipped.
        if activity == GAME:
            d.shell("input", "keyevent", 4)
            time.sleep(0.75)
        launch(d, suite, entry)
        if suite == "sud":
            prove_sud(d)
        return open_page()


def main():
    parser = argparse.ArgumentParser(description="Android 真机 Demo 回归（USB 或无线 ADB）")
    parser.add_argument("suite", choices=["runtime", "sud", "sud-wallet"])
    parser.add_argument("--serial")
    transport = parser.add_mutually_exclusive_group()
    transport.add_argument("--wireless", action="store_true", help="仅使用无线 ADB")
    transport.add_argument("--usb", action="store_true", help="仅使用 USB")
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--first-recent", action="store_true", help="启动最近下载首项")
    selection.add_argument("--entry", help="测试宿主 最近下载列表中的完整名称")
    parser.add_argument("--group", action="append", help="只执行指定分组，可重复")
    parser.add_argument("--list", action="store_true")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path.home()
        / "Desktop/codex/工作辅助（unity插件）/outputs/Android自动化",
    )
    args = parser.parse_args()

    def stop(signum, frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    demo = "runtime" if args.suite == "runtime" else "sud"
    groups = {"runtime": runtime, "sud": sud, "sud-wallet": sud_wallet}[args.suite]()
    if args.group:
        unknown = set(args.group) - {g.id for g in groups}
        if unknown:
            parser.error("未知分组：" + ", ".join(sorted(unknown)))
        groups = [g for g in groups if g.id in args.group]
    if args.list:
        for g in groups:
            print(g.id, "/".join(g.route), "；".join(s.name for s in g.steps))
        return 0
    if any(g.id == "virtual-pay" for g in groups):
        print("本轮包含测试币操作：赠 100、扣 3、退 3，同一测试账户净增 100 币。", file=sys.stderr, flush=True)
    args.output.mkdir(parents=True, exist_ok=True)
    now = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    folder = Path(tempfile.mkdtemp(prefix=f"{now}-{args.suite}-", dir=args.output))
    report = {"suite": args.suite, "connection": "未连接", "started": now, "results": []}
    print(folder, flush=True)
    for g in groups:
        for i, s in enumerate(g.steps):
            report["results"].append(
                {
                    "route": list(g.route),
                    "group": g.id,
                    "step": i + 1,
                    "name": s.name,
                    "status": "PENDING",
                }
            )
    results = report["results"]
    save(folder / "report.json", report)
    rc = 0
    try:
        with tempfile.TemporaryDirectory() as tmp:
            d = Device(args.serial, Path(tmp), wireless=args.wireless, usb=args.usb)
            report["connection"] = d.connection
            if demo == "sud":
                d.scroll_section = (0.64, 0.31)
            report["androidVersion"] = d.shell(
                "getprop", "ro.build.version.release"
            ).strip()
            report["entry"] = args.entry or "已打开的测试包"
            report["model"] = d.shell("getprop", "ro.product.model").strip()
            d.first_recent = args.first_recent and demo == "runtime"
            try:
                launch(d, demo, args.entry)
            finally:
                if getattr(d, "selected_recent", None):
                    report["entry"] = " ".join(d.selected_recent).strip()
            if demo == "runtime":
                from original_runtime import adapt
                report["runtimeProfile"] = d.runtime_profile
                report["hostPackage"] = d.host
                if d.runtime_profile == "original":
                    groups = [adapt(group) for group in groups]
            if demo == "sud":
                prove_sud(d)
            pos = 0
            for g in groups:
                problem = None
                group_start = pos
                for i, s in enumerate(g.steps):
                    row = results[pos]
                    pos += 1
                    try:
                        d.checks = {}
                        d.evidence = []
                        d.log_sources = set()
                        d.system_fields = {}
                        nav_mark = None
                        dependency = problem
                        if g.id == "video-listeners" and i:
                            first = results[group_start]
                            dependency = (
                                first["name"] if first["status"] != "PASS" else None
                            )
                            if (
                                s.name.startswith("off")
                                and results[pos - 2]["status"] != "PASS"
                            ):
                                dependency = results[pos - 2]["name"]
                        if g.id == "video-events" and i:
                            created = results[group_start]
                            dependency = created["name"] if created["status"] != "PASS" else None
                            if s.name == "销毁":
                                dependency = None
                        if (g.id == "video-ended" or g.id.startswith("video-fullscreen-")) and s.name == "销毁":
                            dependency = None
                        if g.id == "system" and i:
                            dependency = None
                            nav_mark = navigate(d, demo, g.route, args.entry)
                        if (g.id in ("debug", "font") and i == len(g.steps)-1):
                            dependency = None  # Always attempt to restore the Demo state.
                        if i and results[group_start]["status"] == "SKIP":
                            raise Skipped(results[group_start]["detail"])
                        if (g.id == "banner" or g.id.startswith("ad-")) and s.name == "销毁实例":
                            dependency = None
                        if g.id == "virtual-pay" and i == 2:
                            dependency = None
                        if demo == "runtime" and i and (g.id in {"debug","battery","vibrate","lifecycle","screen","window","accel","gyro","motion","compass"} and (i != 2 or g.id != "lifecycle")):
                            dependency = None
                        if dependency:
                            raise Blocked("前置步骤未完成：" + dependency)
                        if i == 0:
                            nav_mark = navigate(d, demo, g.route, args.entry)
                        if args.suite == "runtime" and g.id == "system":
                            d.button("清除日志", scroll=-2)
                        d.checks = {}  # Only evidence for this step belongs in its report.
                        mark = nav_mark or d.mark()
                        if s.button:
                            if g.id == "video-listeners":
                                mark = video_control(
                                    d, s.button, [a.name for a in g.steps]
                                )
                            else:
                                mark = d.button(s.button, area=s.area, scroll=s.scroll)
                        if g.id == "network-type":
                            one_time_permission(d)
                        issues = []
                        if s.log:
                            row["expectedLog"] = s.log
                            try:
                                d.expect_log(mark, s.log)
                            except (Failed, Blocked) as exc:
                                issues.append(exc)
                        if s.ui:
                            row["expectedUI"] = s.ui
                            try:
                                d.visible(s.ui)
                            except (Failed, Blocked) as exc:
                                issues.append(exc)
                        detail = "匹配预期回调或页面结果"
                        if s.fn and (not issues or g.id in ("system","battery")):
                            try:
                                detail = s.fn(d, mark)
                            except Skipped:
                                raise
                            except (Failed, Blocked) as exc:
                                issues.append(exc)
                        if issues:
                            error = Failed if any(isinstance(e, Failed) for e in issues) else Blocked
                            raise error("；".join(str(e) for e in issues))
                        row["deviceTimestamp"] = mark[1]
                        if s.ui:
                            row["expectedUI"] = s.ui
                        row.update(status="PASS", detail=detail)
                    except Disconnected:
                        raise
                    except (Failed, Blocked, ValueError, OSError) as exc:
                        if not problem and not isinstance(exc, Skipped):
                            problem = s.name
                            if (
                                g.id
                                not in ("profile", "balance", "virtual-pay", "clipboard", "system")
                                and not g.id.startswith(
                                    ("location-", "auth-", "scope-")
                                )
                                and d.activity() == d.game
                            ):
                                name = f"{g.id}-{i + 1}.png"
                                with suppress(Blocked, OSError):
                                    d.screen()
                                    shutil.copyfile(d.image, folder / name)
                                    row["screenshot"] = name
                        row.update(
                            status="SKIP" if isinstance(exc, Skipped) else "FAIL" if isinstance(exc, Failed) else "BLOCKED",
                            detail=str(exc),
                        )
                        if not isinstance(exc, Skipped):
                            rc = 1
                    row["checks"] = dict(d.checks)
                    if d.log_sources:
                        row["logSources"] = sorted(d.log_sources)
                    if d.evidence:
                        row["observations"] = list(d.evidence)
                    if d.system_fields:
                        row["fields"] = d.system_fields
                    save(folder / "report.json", report)
                    print(
                        g.id, s.name, row["status"], row.get("detail", ""), flush=True
                    )
            try:
                if args.suite == "runtime":
                    d.runtime_home()
                else:
                    open_sud(d, ())
            except Blocked as exc:
                report["endState"] = str(exc)
    except (Blocked, Failed, KeyboardInterrupt, OSError, ValueError) as exc:
        report["interrupted"] = isinstance(exc, KeyboardInterrupt)
        rc = 2
        for row in results:
            if row["status"] == "PENDING":
                row.update(status="BLOCKED", detail=str(exc) or "操作中断")
    finally:
        for row in results:
            if row["status"] == "PENDING":
                row.update(status="BLOCKED", detail="执行器中断，未取得本步证据")
        report["finished"] = datetime.datetime.now().isoformat(timespec="seconds")
        report["counts"] = {
            s: sum(row["status"] == s for row in results)
            for s in ["PASS", "FAIL", "BLOCKED", "SKIP", "PENDING"]
        }
        save(folder / "report.json", report)
        def channels(row):
            labels = {"screen":"屏幕","log":"日志","android":"手机基准"}
            return " ".join(labels[k]+"="+v for k,v in row.get("checks",{}).items())

        (folder / "测试结果.txt").write_text(
            "\n".join(
                [str(report["counts"])]
                + [
                    f"{r['status']:7} {r['group']}/{r['name']}  {r.get('detail', '')}  {channels(r)}"
                    for r in results
                ]
            )
            + "\n"
        )
        print(report["counts"], flush=True)
    return rc


if __name__ == "__main__":
    sys.exit(main())
