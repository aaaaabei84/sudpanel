"""Use the sample's own file-manager UI for workspace creation and all file operations."""

import json
import re

from device import Blocked, Failed, match_row
from scenarios import row_action


class FilePage:
    def __init__(self, device):
        self.d = device
        self.index = 1

    def move_to(self, index):
        # A calibrated scroll is a search accelerator. The final action always needs a visible title and button.
        delta = index - self.index
        direction = 1 if delta >= 0 else -1
        count = max(0, int(abs(delta) * 0.79) - 2)
        for _ in range(count):
            self.d.swipe(direction, section=(0.837, 0.696))
        if delta < 0:
            # Start the bounded heading search slightly above the target.
            for _ in range(4):
                self.d.swipe(-1, section=(0.837, 0.696))
        self.index = index

    def act(self, index, title, button, pattern):
        self.move_to(index)
        cursor = row_action(self.d, title, button, index)
        if getattr(self.d, "runtime_profile", None) == "original":
            pattern = (
                pattern.replace(
                    "fileSystemManager.", r"(?:fileSystemManager|fileSystem|fsm)\."
                )
                .replace(':"', r':\s*"')
                .replace('":25', r'":\s*25')
            )
            pattern = pattern.replace(
                "(success|fail):", r"(success|fail)(?: callback)?:"
            ).replace(" success:", r" success(?: callback)?:")
            if index == 2:
                pattern = (
                    r"^fsm[.]access (success|fail) callback: (\{.*\}|\[object Object\])"
                )
            if index == 11 and button == "同步":
                pattern = r'^fsm[.]readFileSync success:\s*"?Hello world"?$'
            if index == 11 and button == "异步":
                pattern = r'fsm[.]readFile success(?: callback)?(?: msg)?:.*(?:data["\s:]+)?Hello worldappend content'
            if index == 12:
                pattern = r"fsm[.]readFileSync success:.*(?:ArrayBuffer(?:\(25\))?|\[object ArrayBuffer\])"
            if index == 10 and button == "同步":
                pattern = r"fsm[.]writeFileSync success"
            if index == 9:
                hit = self.d.expect_log(
                    cursor, r"fsm[.]readdirSync (?:success|result|return): (.+)"
                )
                if sorted(json.loads(hit[1])) != ["child/", "file.txt"]:
                    raise Failed("读取目录后未得到 child/ 与 file.txt 两项")
                return hit
        return self.d.expect_log(cursor, pattern)

    def enter_dir(self, parent):
        d = self.d
        original = getattr(d, "runtime_profile", None) == "original"
        for _ in range(12 if original else 35):
            rows = d.screen()
            directory = match_row(
                rows,
                "dir/",
                (0, 0.238, 0.56, 0.55) if original else (0, 0.444, 0.55, 0.566),
            )
            if directory:
                y = directory["y"]
                enter = match_row(rows, "进入", (0.55, y - 0.024, 0.76, y + 0.024))
                if enter:
                    cursor = d.mark()
                    d.tap(enter["x"], enter["y"])
                    path = parent.rstrip("/") + "/dir"
                    if original:
                        d.visible(
                            re.escape(path).replace("/", "/+") + r"/?$",
                            area=(0, 0.19, 0.68, 0.24),
                        )
                    else:
                        d.expect_log(
                            cursor, r"^fsm.readdir dirPath: " + re.escape(path) + r"$"
                        )
                    return path
            d.swipe(1, section=(.47,.29) if original else (.545,.488))
        raise Blocked("目录列表中未定位到 dir 的进入按钮")

    def workspace(self):
        parent = "rt-user:/"
        for _ in range(5):
            exists = self.act(
                2,
                "判断当前目录.*dir",
                "异步",
                r"^fileSystemManager.access (success|fail): (\{.*\})",
            )
            new = exists[1] == "fail"
            if new:
                error = json.loads(exists[2])
                if "no such file" not in error.get("ErrMsg", error.get("errMsg", "")):
                    raise Blocked("无法确认测试目录可新建")
                self.act(
                    7,
                    "在当前目录创建名为dir",
                    "异步",
                    r"^fileSystemManager.mkdir success:",
                )
            parent = self.enter_dir(parent)
            if new:
                return parent
        raise Blocked("未找到空闲测试目录")


def roundtrip(d, unused):
    page = FilePage(d)
    owned = page.workspace()
    try:
        page.act(10, "创建名为file", "异步", r"^fileSystemManager.writeFile success:")
        page.act(
            11,
            "以utf8读取",
            "同步",
            r'^fileSystemManager.readFileSync result: "Hello world"$',
        )
        page.act(3, "追加文本", "异步", r"^fileSystemManager.appendFile success:")
        page.act(
            11,
            "以utf8读取",
            "异步",
            r'^fileSystemManager.readFile success: \{"Data":"Hello worldappend content"\}',
        )
        page.act(
            12,
            "以binary读取",
            "同步",
            r"^fileSystemManager.readFileSync result: System.Byte\[\]",
        )
        page.act(
            5,
            "获取file.txt",
            "异步",
            r'^fileSystemManager.getFileInfo success: .*"Size":25\b',
        )
        page.act(8, "递归创建", "异步", r"^fileSystemManager.mkdir success:")
        page.act(4, "拷贝当前", "异步", r"^fileSystemManager.copyFile success:")
        page.act(
            9,
            "读取当前目录中",
            "同步",
            r'^fileSystemManager.readdirSync result: .*"Count":2\b',
        )
        page.act(14, "重命名file", "异步", r"^fileSystemManager.rename success:")
        page.act(15, "重命名dir", "异步", r"^fileSystemManager.rename success:")
        page.act(10, "创建名为file", "同步", r"^fileSystemManager.writeFileSync called")
        page.act(13, "删除当前文件", "异步", r"^fileSystemManager.unlink success:")
    finally:
        # Only clean up the directory whose nonexistence, creation and entry were just verified.
        mark = d.mark()
        original = getattr(d, "runtime_profile", None) == "original"
        d.button(
            "上级|返回上级",
            area=(0.48, 0.18, 0.98, 0.25) if original else (0.48, 0.27, 0.78, 0.38),
        )
        parent = owned.rsplit("/", 1)[0]
        parent = parent if parent != "rt-user:" else "rt-user:/"
        if original:
            d.visible(
                re.escape(parent).replace("/", "/+") + r"/?$",
                area=(0, 0.19, 0.68, 0.24),
            )
        else:
            d.expect_log(mark, r"^fsm.readdir dirPath: " + re.escape(parent) + r"$")
        page.act(16, "递归删除", "异步", r"^fileSystemManager.rmdir success:")
    return "独立目录内写、读、追加、拷贝、重命名及删除完成"
