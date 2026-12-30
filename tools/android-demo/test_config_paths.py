"""android-demo 配置路径解析（2026-12-04 加入）。

背景：宿主包名从源码移到本地 config 后，`workbench_host()` 原来固定用
`Path(__file__).parents[2]`。源码布局下正确（<项目根>/config），但打包后
模块位于 `Contents/app/android-demo`，`parents[2]` 会指到 `Contents/config` 而落空。
本文件锁住候选链行为，防止再退回单一深度。
"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import device


class ConfigPathResolution(unittest.TestCase):
    def test_candidates_cover_both_layouts(self):
        paths = device._config_candidates()
        self.assertGreaterEqual(len(paths), 3, "候选链至少要覆盖源码/打包/当前目录")
        # 源码布局是 parents[2]，打包布局是 parents[1]
        here = Path(device.__file__).resolve()
        self.assertIn(here.parents[2] / "config/android-demo.properties", paths)
        self.assertIn(here.parents[1] / "config/android-demo.properties", paths)

    def test_env_override_takes_priority(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "android-demo.properties").write_text(
                "workbench_host=demo.host\n", encoding="utf-8"
            )
            with patch.dict(os.environ, {"SUDPANEL_CONFIG_DIR": tmp}):
                self.assertEqual(device.workbench_host(), "demo.host")

    def test_missing_key_raises(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "android-demo.properties").write_text(
                "something_else=1\n", encoding="utf-8"
            )
            with patch.dict(os.environ, {"SUDPANEL_CONFIG_DIR": tmp}):
                with self.assertRaises(device.Blocked) as ctx:
                    device.workbench_host()
            self.assertIn("缺少 workbench_host", str(ctx.exception))

    def test_all_missing_lists_tried_paths(self):
        with patch.object(device, "_config_candidates",
                          return_value=[Path("/nonexistent/a"), Path("/nonexistent/b")]):
            with self.assertRaises(device.Blocked) as ctx:
                device.workbench_host()
        message = str(ctx.exception)
        self.assertIn("已尝试", message)
        self.assertIn("/nonexistent/a", message)

    def test_real_config_is_readable(self):
        """本机真实配置存在时必须能读出来（打包前的基本保障）。"""
        if not any(p.exists() for p in device._config_candidates()):
            self.skipTest("本机未配置 android-demo.properties")
        self.assertTrue(device.workbench_host())


if __name__ == "__main__":
    unittest.main()
