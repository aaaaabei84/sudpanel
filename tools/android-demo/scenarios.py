"""Stateful workflows that need round-trip checks or controlled input files."""

import base64
import io
import json
import re
import secrets
import subprocess
import threading
import time
import zipfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from device import GAME, LOBBY, Blocked, Failed, match_row, normalize


def edit(d, x, y, text):
    if not re.fullmatch(r"[a-zA-Z0-9_:/.-]{1,180}", text):
        raise ValueError("unsupported test input")
    d.tap(x, y)
    d.shell("input", "keycombination", 113, 29)
    d.shell("input", "text", text)
    d.shell("input", "keyevent", 66)
    time.sleep(0.5)


@contextmanager
def fixture(d, name, data):
    """Only a single generated, non-sensitive file is exposed on host loopback."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/" + name:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = None
    try:
        port = d.adb("reverse", "tcp:0", "tcp:" + str(server.server_port)).strip()
        if not port.isdecimal():
            raise Blocked("无法分配设备端临时端口")
        yield f"http://127.0.0.1:{port}/{name}"
    finally:
        try:
            if port and port.isdecimal():
                d.adb("reverse", "--remove", "tcp:" + port)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(2)


def get_fixture(d, url):
    d.visible("请输入下载地址")
    edit(d, 0.46, 0.255, url)
    mark = d.mark()
    d.button("获取临时文件")
    hit = d.expect_log(mark, r"^downloadFile success: (\{[^\n]+\})", 10)
    obj = json.loads(hit[1])
    path = obj.get("TempFilePath") or ""
    if obj.get("StatusCode") != 200 or not path.startswith("rt-temp:/"):
        raise Failed("未取得有效的临时路径")
    # Read the INPUT area, not the download status label above it.
    d.visible(re.escape(normalize(path[:17])), area=(0.12, 0.43, 1, 0.50))


def compressed(d, mark):
    data = base64.b64decode(BROTLI)
    with fixture(d, "fixture.br", data) as url:
        get_fixture(d, url)
        for name, log in [
            ("readCompressedFile", r"^fileSystemManager\.readCompressedFile success:"),
            (
                "readCompressedFileSync",
                r"^fileSystemManager\.readCompressedFileSync result: System.Byte\[\]",
            ),
        ]:
            d.swipe(1, section=(0.66, 0.32))
            cursor = d.mark()
            sync = name.endswith("Sync")
            d.button(
                name + "|readCompressedFileSy" if sync else name,
                area=(0.52 if sync else 0.02, 0.60, 0.97 if sync else 0.49, 0.89),
            )
            d.expect_log(cursor, log)
            d.visible(normalize(name) + "successbytelength:41")
            if re.search(
                r"Maximum call stack size exceeded|WebAssembly RuntimeError",
                d.logs(cursor),
                re.I,
            ):
                raise Failed("读取期间出现运行时异常")
    return "临时路径已回填，同步与异步解压均为 41 字节"


def compressed_content(d, _):
    expected = "234567892345678923456789"
    data = base64.b64decode("HxEA+I+UrEO7Oqdne135/UY8cQDhAg==")
    with fixture(d, "content.br", data) as url:
        get_fixture(d, url)
        field = match_row(d.screen(), "previewLength", (0, .35, 1, .83))
        if not field:
            raise Blocked("无法定位预览长度输入框")
        edit(d, field["x"], field["y"], str(len(expected)))
        for sync in (False, True):
            name = "readCompressedFile" + ("Sync" if sync else "")
            d.swipe(1, section=(.66, .32))
            mark = d.button(name + "|readCompressedFileSy" if sync else name,
                            area=(.52 if sync else .02, .60, .97 if sync else .49, .89))
            receipt = (r"^fileSystemManager\.readCompressedFileSync result: System.Byte\[\]" if sync
                       else r"^fileSystemManager\.readCompressedFile success:")
            d.expect_log(mark, receipt)
            d.visible(normalize(name) + r"successbytelength:18base64previewlength:24base64preview:" + expected)
            d.observation("screen", name + " 返回的全部 18 字节与测试样本一致")
    return "同步、异步均返回相同的全部 18 字节，与原始样本逐字节一致"


def invalid_compressed(d, _):
    # Trusted fixture containing plain text instead of a Brotli stream.
    with fixture(d, "plain.txt", b"hello from runtime QA") as url:
        get_fixture(d, url)
        d.swipe(1, section=(.66, .32))
        mark = d.button("readCompressedFile", area=(.02, .6, .49, .89))
        result = d.expect_log(mark, r"^fileSystemManager\.readCompressedFile fail: (\{[^\n]+\})")
        response = json.loads(result[1])
        if response.get("ErrCode") != 12 or "decompress" not in response.get("ErrMsg", "").lower():
            raise Failed("非 Brotli 文件返回了不同的失败原因")
        d.expect_log(mark, r"^fsm\.readCompressedFile complete")
        d.visible(r'readcompressedfilefail.*decompress.*errcode.{0,5}12')
    return "普通文件触发预期解压失败，页面和回调均有错误码 12"


def default_network(d, mark):
    original = getattr(d,"runtime_profile",None) == "original"
    if not original:
        d.expect_log(mark, r"^SUD\.GetNetworkType return: True$")
    state = d.shell("dumpsys", "connectivity")
    active = re.search(r"Active default network:\s*(\d+)", state)
    if active is None:
        raise Blocked("Android 未提供可核实的默认网络")
    route = re.search(r"NetworkAgentInfo\{network\{" + active[1] + r"\}[^\n]*?ni\{(\w+) CONNECTED", state)
    expected = {"WIFI": "wifi", "ETHERNET": "ethernet", "MOBILE": "(?:2g|3g|4g|5g)"}
    if route is None or route[1] not in expected:
        raise Blocked("Android 默认网络类型无法与 Demo 枚举对照")
    if original:
        d.expect_log(mark, r'^getNetworkType success: .*"networkType":\s*"' + expected[route[1]] + '"')
    d.visible(r"网络状态[:：]" + expected[route[1]])
    d.record_check("android", "PASS")
    return "页面网络类型与 Android 默认网络一致，接口调用和完成日志已核实"


def zip_read(d, mark):
    with io.BytesIO() as output:
        token = secrets.token_hex(4)
        name = "case" + token + ".txt"
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr(name, "QA" + token)
        data = output.getvalue()
    with fixture(d, "fixture.zip", data) as url:
        get_fixture(d, url)
        d.swipe(1, section=(0.66, 0.32))
        cursor = d.mark()
        d.button("readZipEntry|readZipEntrу", scroll=2)
        d.expect_log(cursor, r'^fileSystemManager\.readZipEntry success: .*"Count":1\b')
        d.visible(re.escape(name) + r".{0,60}preview[:：=]qa" + token, timeout=6)
    return "本次 ZIP 的唯一条目名称和文本与生成的夹具相符"


def storage(d, mark):
    # Use three independent key inputs. Never clear the app-wide store.
    key = "qa" + secrets.token_hex(4)
    value = "val" + secrets.token_hex(4)
    edit(d, 0.60, 0.208, key)
    edit(d, 0.60, 0.257, value)
    # Keyboard focus can scroll the layout. Re-open to top only via an upward list reset.
    d.swipe(-1)
    cur = d.mark()
    d.button("设置")
    d.expect_log(
        cur, re.escape("localStorage.setItem key: " + key + ", value: " + value)
    )
    d.expect_log(cur, r"localStorage\.setItem success")
    try:
        d.swipe(-1)
        edit(d, 0.60, 0.738, key)
        cur = d.mark()
        d.button("获取", scroll=2)
        d.expect_log(cur, re.escape('localStorage.getItem value: "' + value + '"'))
        d.swipe(-1)  # Bring the getItem result back into view after tapping Get.
        d.visible("内容[:：]" + re.escape(value))
    finally:
        d.swipe(-1)
        edit(d, 0.60, 0.499, key)
        d.swipe(-1)
        cur = d.mark()
        d.button("移除")
        d.expect_log(cur, re.escape("localStorage.removeItem key: " + key))
        d.expect_log(cur, r"localStorage\.removeItem success")
    return "独立随机键值写入、读回和删除"


def clipboard(d, mark):
    # Operate only on the demo's synthetic text; never export clipboard logs.
    d.button("剪切", scroll=2)
    d.expect_log(mark, r"setClipboardData complete")
    cur = d.button("获取", scroll=-2)
    d.expect_log(cur, r"^SUD\.GetClipboardData return: True$")
    d.expect_log(cur, r"^getClipboardData complete$")
    d.visible("剪切测试内容", area=(0, 0.19, 1, 0.36))
    return "读取结果显示测试文本"


BROTLI = "CxSAUnVudGltZSB2aXZvIFFBIEJyb3RsaSBzYW1wbGUgMjAyNi0xMS0zMC4D"


def cache_files(d, mark):
    with fixture(d, "test.txt", b"runtime-cache-fixture") as url:
        d.visible(r"https?://")
        edit(d, 0.45, 0.255, url)
        saved = []
        for sync in (False, True):
            cur = d.mark()
            d.button("下载")
            hit = d.expect_log(cur, r"^downloadFile success: (\{.*\})")
            if not json.loads(hit[1]).get("TempFilePath"):
                raise Failed("未返回临时文件")
            cur = d.mark()
            d.button("saveFileSync" if sync else "saveFile")
            if sync:
                hit = d.expect_log(
                    cur, r'^fileSystemManager.saveFileSync result: ("rt-cache:/[^"]+")'
                )
                path = json.loads(hit[1])
            else:
                hit = d.expect_log(
                    cur, r"^fileSystemManager.saveFile success: (\{.*\})"
                )
                path = json.loads(hit[1])["SavedFilePath"]
            if not re.fullmatch(r"rt-cache:/[a-zA-Z0-9._/-]+", path):
                raise Failed("返回的缓存路径格式异常")
            saved.append(path)
            d.visible("rt-cache:/", area=(0, 0.53, 1, 0.66))
        d.swipe(1, section=(0.66, 0.28))
        cur = d.mark()
        d.button("getSavedFileList")
        hit = d.expect_log(
            cur, r"^fileSystemManager.getSavedFileList success: (\{.*\})"
        )
        count = json.loads(hit[1])["FileList"]["Count"]
        if count < len(set(saved)):
            raise Failed("列表记录数量不足")
        for path in dict.fromkeys(saved):
            # Only pass through the full path returned by this invocation.
            rows = d.screen()
            label = next(
                (r for r in rows if normalize(r["text"]) == "删除已保存文件"), None
            )
            if not label:
                raise Blocked("未定位缓存删除区")
            cursor = d.mark()
            edit(d, 0.56, label["y"] + 0.052, path)
            d.expect_log(
                cursor, re.escape("input=removeSavedFileInput, value=" + path) + r"$"
            )
            cursor = d.mark()
            d.button("removeSavedFile")
            d.expect_log(cursor, r"fileSystemManager.removeSavedFile success:")
            cursor = d.mark()
            d.button("getSavedFileList", scroll=2)
            result = d.expect_log(
                cursor, r"^fileSystemManager.getSavedFileList success: (\{.*\})"
            )
            count -= 1
            if json.loads(result[1])["FileList"]["Count"] != count:
                raise Failed("删除后条目数未减少一项")
    return "同步及异步保存返回路径，删除本次记录后列表计数匹配"


def row_action(d, heading, button, index, area=(0, .58, 1, .885), attempts=50):
    # Read the visible neighbours to choose the scroll direction, including after
    # entering a directory. Unity's scroll position can change independently.
    headings = (r"判断当前目录名为file", r"判断当前目录名为dir", r"为名为file",
                r"拷贝当前", r"获取file[.]?txt", r"获取dir的文件信息",
                r"在当前目录创建名为dir", r"递归创建名为dir", r"读取当前目录中",
                r"在当前目录创建名为file", r"以utf8读取", r"以binary读取",
                r"删除当前文件", r"重命名file", r"重命名dir", r"递归删除",
                r"判断file[.]?txt", r"获取dir的stats", r"解压缩zipfile",
                r"写大小为1m", r"写大小为10m")
    original = getattr(d,"runtime_profile",None) == "original"
    if original:
        area=(0,.565,1,.955)
    for _ in range(attempts):
        rows = [r for r in d.screen() if area[1] < r["y"] < area[3]]
        candidates = []
        for r in rows:
            t = normalize(r["text"])
            for i, pattern in enumerate(headings, 1):
                if re.search(pattern, t, re.I):
                    candidates.append((i, r))
                    break
        targets = [r for n, r in candidates if n == index]
        if len(targets) > 1:
            raise Blocked("动作区标题不唯一：" + heading)
        if targets:
            y = targets[0]["y"]
            if original:
                offset=.01 if button=="同步" else .07
                hit=match_row(rows,button,(.79,y+offset-.036,.98,min(area[3],y+offset+.036)))
            else:
                hit = match_row(rows, button, (.16, y + .086, .85, min(area[3], y + .146)))
            if hit and original:
                console = next((r for r in rows if normalize(r["text"])=="vconsole"),None)
                if console and abs(hit["x"]-console["x"])<.13 and abs(hit["y"]-console["y"])<.035:
                    d.swipe(1,(.81,.745))
                    continue
            if hit:
                if original:
                    if not (.585 < hit["y"] < .924):
                        d.swipe(1 if hit["y"]>.924 else -1,(.81,.745))
                        continue
                    # Cocos scrolls with inertia. Resolve this card once more before acting.
                    stable=d.screen()
                    heading=next((r for r in stable if abs(r["y"]-y)<.012 and re.search(headings[index-1],normalize(r["text"]),re.I)),None)
                    if not heading:
                        continue
                    return d.button(button,area=(.78,hit["y"]-.024,.98,hit["y"]+.024))
                mark = d.mark()
                d.tap(hit["x"], hit["y"])
                return mark
        direction = -1 if candidates and index < min(i for i, _ in candidates) else 1
        d.swipe(direction, (.825, .77) if targets else (.835, .743))
    raise Blocked("找不到动作区标题及对应按钮：" + heading)


def download(d, mark):
    # Instance-identical button text is disambiguated by visible case heading.
    for title, status, area in [
        ("正常文件", "200", (0.15, 0.30, 0.50, 0.40)),
        ("测试返回404", "404", (0.15, 0.52, 0.50, 0.62)),
    ]:
        d.visible(title)
        cur = d.mark()
        d.button("下载", area=area)
        verb = "success" if status == "200" else "fail"
        d.expect_log(cur, rf'^downloadFile {verb}: .*"StatusCode":{status}\b')
    return "正常下载 200，指定缺失资源 404"


def upload(d, mark):
    cur = d.button("上传", area=(.15, .30, .50, .40))
    d.expect_log(cur, r"^SUD\.UploadFile params: url=https://")
    d.expect_log(cur, r'^uploadFile success: .*"StatusCode":200\b')
    d.expect_log(cur, r"^uploadFile complete")
    d.visible("测试成功", area=(0, .12, 1, .40))
    return "HTTPS 上传返回 200，页面显示成功"


def http_upload(d, mark):
    cur = d.button("上传", area=(.15, .52, .50, .62))
    d.expect_log(cur, r"^SUD\.UploadFile params: url=http://")
    d.expect_log(cur, r'^uploadFile success: .*"StatusCode":200\b')
    d.expect_log(cur, r"^uploadFile complete")
    d.visible("测试成功", area=(0, .40, 1, .62))
    return "普通 HTTP 上传返回 200，页面显示成功"


def fps_result(d, mark):
    fps = d.expect_log(mark, r"^SUD\.SetPreferredFramesPerSecond return: True, fps: (\d+)$")[1]
    d.visible(r"当前帧率[:：]"+fps+r"(?!\d)")
    return "帧率设置回执与页面设置值一致"


def order_result(d, mark):
    text = d.visible(r"暂无订单|订单状态|订单号")
    if "暂无订单" in text:
        return "页面显示暂无订单；Demo 在该分支直接更新状态文本，不调用查询接口"
    logs = d.logs(mark)
    if "[OpenPass API] 调用 gameServer.queryOrder" in logs:
        d.expect_log(mark, r"^\[OpenPass API\] gameServer\.queryOrder => 订单状态[:：].+")
        return "订单页面和本次查询回调一致"
    return "已核实订单页面；本步只进入页面，尚未发起刷新订单请求"


def touch(d, mark):
    cur = d.button("添加监听", area=(0.16, 0.26, 0.50, 0.40))
    try:
        d.expect_log(cur, r"^SUD\.OnTouchStart return: True$")
        d.tap(0.21, 0.225)
        d.visible("开始位置", area=(0, 0.20, 1, 0.44))
    finally:
        cur = d.button("移除监听", area=(0.5, 0.26, 0.88, 0.45))
        d.expect_log(cur, r"^SUD\.OffTouchStart return: True$")
    return "实际触摸触发 touchStart"


def keyboard(d, mark):
    cur = d.button("弹出测试键盘", scroll=3)
    try:
        d.expect_log(cur, r"^SUD\.ShowKeyboard return: True$")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if "mInputShown=true" in d.shell("dumpsys", "input_method"):
                d.record_check("android", "PASS")
                return "日志确认调用成功，Android IME 已弹出"
            time.sleep(0.25)
        raise Failed("Android 输入法未显示")
    finally:
        if "mInputShown=true" in d.shell("dumpsys", "input_method"):
            d.shell("input", "keyevent", 4)


def udp(d, mark):
    port = str(30000 + secrets.randbelow(20000))
    # Android toybox is the peer, bound only to the handset's loopback.
    capture = d.shell("mktemp", "/data/local/tmp/sud-qa-udp-XXXXXX").strip()
    if not re.fullmatch(r"/data/local/tmp/sud-qa-udp-[a-zA-Z0-9]+", capture):
        raise Blocked("未取得本轮 UDP 接收文件")
    peer = subprocess.Popen(
        d.prefix
        + [
            "shell",
            "timeout",
            "120",
            "toybox",
            "nc",
            "-u",
            "-l",
            "-s",
            "127.0.0.1",
            "-p",
            port,
            "tee",
            capture,
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    original = getattr(d, "runtime_profile", None) == "original"
    previous_scroll=d.scroll_section
    if original:
        d.scroll_section=(.70,.34)
    created = False
    try:
        time.sleep(0.2)
        if peer.poll() is not None:
            raise Blocked("手机未能启动临时 UDP 回显端")
        if original:
            edit(d,.58,.16,"127.0.0.1")
            edit(d,.58,.21,port)
            edit(d,.58,.31,"hello")
            for pattern,y in ((r"127[.]0[.]0[.]1",.16),(port,.21),("hello",.31)):
                d.visible("^"+pattern+"$",area=(.30,y-.024,.95,y+.024))
        else:
            edit(d, 0.58, 0.258, port)
        cursor = d.mark()
        d.button("创建")
        d.expect_log(cursor, r"^createUDPSocket success" if original else r"^SUD.CreateUDPSocket result: True")
        created = True
        center = (0.42, 0.18, 0.62, 0.875)
        if original:
            center = (0,.10,1,.96)
        for name in ["onListen|onListening", "onMessage", "onClose"]:
            d.button(name, scroll=8, area=center)
        cursor = d.mark()
        d.button("绑定", scroll=-8, area=center)
        d.expect_log(cursor, r"^(?:UDPSocket|udp)[.]onListening (?:event|callback)")
        d.button("设置TTL", scroll=4, area=center)
        d.expect_log(cursor, r"^udp.setTTL params:" if original else r"^UDPSocket.SetTTL called")
        for button in ["Send", "Write"]:
            if button == "Write":
                d.button("连接", scroll=-5, area=center)
            cursor = d.mark()
            d.button(button, scroll=6, area=center)
            hit = d.expect_log(cursor, r"^(?:UDPSocket|udp)[.]onMessage (?:event|callback): (\{.*\})")
            # Unity renders byte[] symbolically, so validate peer and received byte count.
            match = re.search(
                r'"RemoteInfo":\{"Address":"127.0.0.1","Family":"IPv4","Port":(\d+),"Size":(\d+)',
                hit[1],
            )
            if original:
                info=json.loads(hit[1]).get("remoteInfo",{})
                valid=(info.get("address"),info.get("port"),info.get("size"))==("127.0.0.1",int(port),5)
            else:
                valid=bool(match and match.groups()==(port,"5"))
            if not valid:
                raise Failed("UDP 回包来源或字节数与测试消息不符")
        received = d.adb("exec-out", "cat", capture, binary=True)
        if received != b"hellohello":
            d.record_check("android", "FAIL")
            raise Failed("手机回显端收到的数据与两次发送的 hello 不一致")
        d.record_check("android", "PASS")
        d.observation("android", "UDP 回显端接收字节等于两次 hello")
        cursor = d.mark()
        d.button("关闭", scroll=8 if original else -8)
        created = False
        d.expect_log(cursor, r"^(?:UDPSocket|udp)[.]onClose (?:event|callback)")
        return "本机回环收发两次 hello，核对端口、长度、监听与关闭回调"
    finally:
        peer.terminate()
        try:
            peer.wait(timeout=2)
        except subprocess.TimeoutExpired:
            peer.kill()
            peer.wait()
        d.shell("rm", "-f", capture)
        try:
            if created and d.activity() == d.game:
                d.button("关闭", scroll=8 if original else -8)
        finally:
            d.scroll_section=previous_scroll


def resize(d, mark):
    current = d.shell("wm", "size")
    if "Override size:" in current:
        raise Blocked("当前已有显示尺寸覆盖，保留现有设置")
    physical = re.search(r"Physical size: (\d+)x(\d+)", current)
    if not physical:
        raise Blocked("无法确定原始显示尺寸")
    w, h = map(int, physical.groups())
    nw, nh = int(w * 0.9), int(h * 0.9)

    def observed(cursor, width, height):
        hit = d.expect_log(cursor, r"^onWindowResize event: (\{.*\})")
        obj = json.loads(hit[1])
        if (obj.get("WindowWidth",obj.get("windowWidth")), obj.get("WindowHeight",obj.get("windowHeight"))) != (width, height):
            raise Failed("窗口回调尺寸与 ADB 设置不一致")

    try:
        d.shell("wm", "size", f"{nw}x{nh}")
        observed(mark, nw, nh)
    finally:
        back = d.mark()
        d.shell("wm", "size", "reset")
    observed(back, w, h)
    d.visible(fr"窗口宽[:：]{w}窗口高[:：]{h}")
    return f"窗口回调 {nw}×{nh}，恢复后 {w}×{h}"


def exit_game(d, mark):
    rows = d.screen()
    button = match_row(rows, "退出", (0.28, 0.6, 0.74, 0.86))
    if button:
        x, y = button["x"], button["y"]
    else:
        # The short exit label can disappear from OCR in the full screen. The three
        # scene cards share a layout. Require both reference cards to agree.
        if not match_row(rows, "基础/生命周期", (0.24, 0.08, 0.8, 0.18)):
            raise Blocked("生命周期页标题不匹配")
        headings = []
        for text in ("onhide", "onshow", "点击退出小游戏"):
            matches = [
                r for r in rows if text in normalize(r["text"]) and 0.18 < r["y"] < 0.65
            ]
            if len(matches) != 1:
                raise Blocked("退出区缺少唯一标题：" + text)
            headings.append(matches[0])
        refs = sorted(
            (
                r
                for r in rows
                if normalize(r["text"]) in ("绑定", "取消绑定") and 0.30 < r["x"] < 0.70
            ),
            key=lambda r: r["y"],
        )
        if len(refs) != 2:
            raise Blocked("无法校准生命周期按钮位置")
        offsets = [refs[i]["y"] - headings[i]["y"] for i in range(2)]
        if not (
            0.09 < offsets[0] < 0.15
            and abs(offsets[0] - offsets[1]) < 0.008
            and abs(refs[0]["x"] - refs[1]["x"]) < 0.015
        ):
            raise Blocked("生命周期卡片布局不一致")
        x = refs[1]["x"]
        y = headings[2]["y"] + sum(offsets) / 2
        if not 0.62 < y < 0.86:
            raise Blocked("退出按钮超出已识别区域")
    mark = d.mark()
    d.tap(x, y)
    d.expect_log(mark, r"^SUD.ExitMiniProgram return: True")
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if d.activity() == d.lobby:
            if d.lobby != LOBBY:
                d.record_check("android", "PASS")
                return "已回到 工作台宿主 工作台首页"
            d.visible("最近下载", area=(0, 0.13, 1, 0.70))
            return "已返回 测试宿主 最近下载列表"
        time.sleep(0.2)
    raise Failed("未返回 测试宿主 首页")


def one_time_permission(d):
    activity = d.activity()
    if (
        activity
        != "com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity"
    ):
        return
    rows = d.screen()
    if "hellopink" not in normalize(" ".join(r["text"] for r in rows)):
        raise Blocked("授权弹窗归属未核实")
    option = match_row(rows, "本次使用时允许|仅此次允许|仅本次允许", (0, 0.36, 1, 0.97))
    if option:
        d.tap(option["x"], option["y"], activity)
    else:
        d.guard(activity)
        d.shell("input", "keyevent", 4)
    time.sleep(0.7)


def location_result(d, mark):
    one_time_permission(d)
    enabled = d.shell("cmd", "location", "is-location-enabled").strip()
    hit = d.expect_log(mark, r"^getLocation (success|fail): (.+)", timeout=15)
    if hit[1] == "fail":
        if enabled == "false":
            d.visible("定位失败|定位服务未开启|权限不足|获取位置失败|定位权限|权限授权失败|getlocationfailed|authorizationfailed")
            return "系统定位关闭，收到失败回调"
        raise Blocked("定位未取得有效坐标，需检查提供程序和授权")
    data = json.loads(hit[2])
    if not (
        -90 <= float(data["Latitude"]) <= 90 and -180 <= float(data["Longitude"]) <= 180
    ):
        raise Failed("定位回调坐标越界")
    d.visible("定位成功")
    return "页面和回调均确认定位成功，坐标范围有效"


def auth_result(d, mark):
    one_time_permission(d)
    hit = d.expect_log(mark, r"^authorize (success|fail:)")
    if hit[1].rstrip(":") == "fail":
        d.visible("状态[:：]用户已拒绝")
        raise Blocked("日志与页面均显示拒绝授权，成功分支未验证")
    d.visible("状态[:：]用户已授权")
    return "收到授权成功回调"


def sheet_option(option):
    def check(d, mark):
        if option == "取消":
            d.visible("选项b")
            d.button("取消", area=(0, .22, 1, .98))
            hit = d.expect_log(mark, r"^\[OpenPass API\] sud\.showActionSheet => showActionSheet 失败: (.*(?:cancel|取消).*)$", timeout=8)
            d.visible(r"showactionsheet失败.*(?:cancel|取消)", area=(0, .03, 1, .72))
            return "取消选择后收到对应回调，" + hit[1][:60]
        index = "ABC".index(option)
        d.visible("选项" + option.lower())
        d.button("选项 " + option, area=(0, .18, 1, .96))
        message = "showActionSheet 成功: 点击了第 " + str(index) + " 项"
        d.expect_log(mark, r"^\[OpenPass API\] sud\.showActionSheet => " + re.escape(message) + "$")
        d.visible(re.escape(normalize(message)), area=(0, .03, 1, .72))
        return "选项 " + option + " 的界面结果和回调索引均为 " + str(index)
    return check


def modal_choice(choice):
    def check(d, mark):
        d.visible("模态弹窗")
        d.button(choice, area=(0, .23, 1, .80))
        result = "showModal 成功: 用户点击" + choice
        d.expect_log(mark, r"^\[OpenPass API\] sud\.showModal => " + re.escape(result) + "$")
        d.visible(re.escape(normalize(result)), area=(0, .03, 1, .72))
        return "弹窗、回调及页面状态均核对为" + choice
    return check


def scoped_permission(label):
    def check(d, mark):
        one_time_permission(d)
        hit = d.expect_log(
            mark,
            r"\[OpenPass API\] sud\.authorize => (authorize 成功|authorize 失败): "
            + re.escape(label),
        )
        d.visible(re.escape(normalize(hit[1]+": "+label)).replace(":", "[:：]"), area=(0, 0.06, 1, 0.89))
        if "失败" in hit[1]:
            raise Blocked("授权被拒绝：" + label)
        return "授权成功，作用域匹配"

    return check


def app_header(d, mark):
    for btn in ("监听响应头", "监听进度"):
        d.button(btn, scroll=3)
    cursor = d.mark()
    d.button("上传", area=(0.08, 0.74, 0.33, 0.86))
    d.expect_log(cursor, r'^uploadFile success: .*"StatusCode":200\b')
    issues = []
    try:
        d.expect_log(cursor, r'^uploadTask.onHeadersReceived event: .*"Count":[1-9]')
    except (Failed, Blocked) as exc:
        issues.append(exc)
    try:
        d.visible(r'header[:：][({｛（].{0,100}(?:count["”]?[:：][1-9]|content-type|content-length)')
    except (Failed, Blocked) as exc:
        issues.append(exc)
    if issues:
        error = Failed if any(isinstance(e, Failed) for e in issues) else Blocked
        raise error("；".join(str(e) for e in issues))
    return "上传成功、回调包含响应头，且页面 header 已填入"


def upload_error(d, area, expected, description):
    cur = d.mark()
    d.button("上传", area=area)
    hit = d.expect_log(cur, r"^uploadFile fail: (\{.*\})")
    message = json.loads(hit[1]).get("ErrMsg", "")
    if not re.search(expected, message, re.I):
        raise Failed(description + "实际错误：" + message[:80])
    return description + "返回预期错误"


def network_errors(d, mark):
    d.visible("文件不存在")
    return upload_error(
        d, (0.15, 0.72, 0.49, 0.83), r"no such file|not found|enoent", "缺文件"
    )


def timeout_upload(d, mark):
    d.swipe(1)
    d.visible("服务端连接超时")
    return upload_error(d, (0.16, 0.50, 0.49, 0.61), r"timeout|timed out", "超时")


def screen_brightness(d, mark):
    previous = d.shell("settings", "get", "system", "screen_brightness").strip()
    if not previous.isdecimal():
        raise Blocked("无法取得系统亮度基线")
    try:
        cursor = d.button("setScreenBrightness")
        d.expect_log(
            cursor,
            r"^\[OpenPass API\] sud.setScreenBrightness => setScreenBrightness 成功",
        )
        cursor = d.button("getScreenBrightness")
        d.expect_log(
            cursor,
            r"^\[OpenPass API\] sud.getScreenBrightness => 当前屏幕亮度[:：]\s*0\.8(?:0+)?\b",
        )
        d.visible(r"当前屏幕亮度[:：]0[.]8(?:0+)?(?!\d)", area=(0, .06, 1, .7))
    finally:
        if (
            d.shell("settings", "get", "system", "screen_brightness").strip()
            != previous
        ):
            d.shell("settings", "put", "system", "screen_brightness", previous)
    return "设置为 0.8 后读回匹配，系统亮度基线已核对"


def download_observers(d, mark):
    for name in ("监听响应头", "监听进度"):
        d.button(name, scroll=4)
    cursor = d.button("下载", area=(0.10, 0.73, 0.31, 0.87))
    header = d.expect_log(cursor, r"^downloadTask\.onHeadersReceived event: (\{.*\})$")
    progress = d.expect_log(cursor, r"^downloadTask\.onProgressUpdate event: (\{.*\})$")
    downloaded = d.expect_log(cursor, r"^downloadFile success: (\{.*\})$")
    d.expect_log(cursor, r"^downloadFile complete")
    result = json.loads(downloaded[1])
    header_count = json.loads(header[1]).get("Header", {}).get("Count")
    sizes = json.loads(progress[1])
    if result.get("StatusCode") != 200 or not isinstance(header_count, int) or header_count < 1:
        raise Failed("响应头事件或下载成功回调的字段无效")
    if result.get("Header", {}).get("Count") != header_count:
        raise Failed("响应头回调与最终下载结果的响应头数量不一致")
    pct = sizes.get("Progress")
    written, total = sizes.get("TotalBytesWritten"), sizes.get("TotalBytesExpectedToWrite")
    if not all(isinstance(v, int) for v in (pct, written, total)) or not (0 <= pct <= 100 and 0 <= written <= total and total > 0):
        raise Failed("进度回调的百分比或字节数无效")
    d.visible(r"header[:：].{0,110}count.{0,5}" + str(header_count))
    d.observation("log", f"响应头 {header_count} 项，进度事件 {written}/{total}，HTTP 200")
    return "响应头数量与下载结果及页面一致，进度事件字节数有效，下载完成"


def cancel_transfer(upload_mode):
    def check(d, mark):
        verb = "上传" if upload_mode else "下载"
        area = (0.22, 0.30, 0.45, 0.40) if upload_mode else (0.22, 0.72, 0.45, 0.83)
        if getattr(d,"runtime_profile",None) == "original":
            area = (.08,.20 if upload_mode else .58,.48,.31 if upload_mode else .72)
        rows = d.screen()
        start = match_row(rows, verb, area)
        stop = match_row(rows, "取消" + verb, (0.52, area[1], 0.82, area[3]))
        if not start or not stop or abs(start["y"] - stop["y"]) > 0.015:
            raise Blocked("未定位同一任务的开始和取消按钮")
        task = (
            "uploadTask" if upload_mode else "downloadTask"
        ) + r"\.abort params: void"
        for delay in [0.04, 0.10, 0.16] if upload_mode else [0.18]:
            d.guard()
            cursor = d.mark()
            x1, y1 = round(start["x"] * d.width), round(start["y"] * d.height)
            x2, y2 = round(stop["x"] * d.width), round(stop["y"] * d.height)
            # Both coordinates are measured on the same validated screen. Keep
            # host OCR and ADB round-trip latency outside the cancellation window.
            d.shell(f"input tap {x1} {y1}; sleep {delay}; input tap {x2} {y2}")
            try:
                d.expect_log(cursor, task, timeout=2, record=False)
                break
            except (Failed, Blocked):
                if "uploadFile complete" not in d.logs(cursor) or not upload_mode:
                    raise Blocked("未取得中止调用，任务状态未核实")
        else:
            raise Blocked("测试文件在取得中止调用前已传输完成")
        d.expect_log(
            cursor,
            ("uploadFile" if upload_mode else "downloadFile") + r" fail: .*?(?:abort(?:ed)?|interrupted|cancel(?:led|ed))",
        )
        return "任务取消并收到中止回调"

    return check


def video_control(d, name, actions):
    """Navigate by ordered video controls; use the visible neighbours to choose scroll direction."""
    from difflib import get_close_matches

    controls = ["创建视频", "速率1", "速率1.5", "速率3", "播放", "暂停", "销毁",
                "全屏(0)", "全屏(90)", "全屏(-90)", "退出全屏", "音量+10", "音量-10"]
    display_order = controls + [a for a in actions if a not in controls]
    vocabulary = {normalize(x): i for i, x in enumerate(display_order)}
    target = vocabulary[normalize(name)]
    for _ in range(38):
        rows = d.screen()
        found = []
        for r in rows:
            if not (0.03 < r["x"] < 0.82 and 0.37 < r["y"] < 0.84):
                continue
            t = normalize(r["text"])
            if t not in vocabulary and t.startswith(("on", "off")):
                near = get_close_matches(t, vocabulary, n=2, cutoff=0.93)
                if len(near) == 1:
                    t = near[0]
            if t in vocabulary:
                found.append((vocabulary[t], r))
        hits = [row for index, row in found if index == target]
        if len(hits) == 1:
            mark = d.mark()
            d.tap(hits[0]["x"], hits[0]["y"])
            return mark
        if len(hits) > 1:
            raise Blocked("视频控件重名：" + name)
        direction = 1
        distance = 0
        if found:
            indexes = [i for i, _ in found]
            distance = min(abs(i - target) for i in indexes)
            if min(indexes) < target < max(indexes):
                raise Blocked("相邻控件可见，未能可靠识别：" + name)
            if target < min(indexes):
                direction = -1
        section = (.76, .48) if distance >= 6 else (.66, .54)
        d.swipe(direction, section=section)
    raise Blocked("未找到视频控件：" + name)
