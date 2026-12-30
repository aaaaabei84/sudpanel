"""Read-only diagnostics and start validation against a caller-supplied isolated loopback service."""

import argparse
import json
import urllib.error
import urllib.request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    api = f"http://127.0.0.1:{args.port}/api/android-demo"

    def status(path, body=None, origin=None):
        headers = {"Content-Type": "application/json"}
        if origin:
            headers["Origin"] = origin
        req = urllib.request.Request(
            api + path,
            headers=headers,
            data=json.dumps(body).encode() if body else None,
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code

    checks = [
        ("读取最近任务", status("/latest"), 200),
        (
            "跨站写入拒绝",
            status(
                "/runs",
                {"suite": "runtime", "serial": "fixture"},
                "https://example.invalid",
            ),
            403,
        ),
        (
            "未知套件拒绝",
            status("/runs", {"suite": "../fixture", "serial": "fixture"}),
            400,
        ),
        (
            "非法设备参数拒绝",
            status("/runs", {"suite": "sud", "serial": "--bad argument"}),
            400,
        ),
        ("非法报告编号拒绝", status("/runs/not-a-run"), 400),
    ]
    for name, got, expected in checks:
        if got != expected:
            raise SystemExit(f"{name}: HTTP {got}, expected {expected}")
        print(name, "OK")


if __name__ == "__main__":
    main()
