import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock

from device import Blocked, Device, Failed, fresh_messages, match_row, select_transport, usb_transport
from run import save
from suites import runtime, sud, sud_response


class AdversarialChecks(unittest.TestCase):
    def test_runtime_current_home_starts_without_navigation(self):
        from run import launch
        from unittest.mock import patch
        # 宿主包名只存在于本地 config；单测用假包名校验判定逻辑，不依赖真值。
        host="example.fixture.workbench"
        d=object.__new__(Device)
        d.activity=Mock(return_value=host+"/example.demo.features.workbenchgame.presentation.SUDWorkbenchGameActivity")
        d.screen=Mock(return_value=[dict(text=t,x=.4,y=.10 if t.startswith("Runtime") else .3) for t in ("Runtime V3 API", "基础","网络","文件系统")])
        d.tap=Mock()
        with patch("device.workbench_host",return_value=host):
            launch(d,"runtime",None)
            self.assertEqual((d.host,d.runtime_profile),(host,"original"))
            d.screen.return_value=[dict(text="返回",x=.08,y=.10)]
            with self.assertRaises(Blocked):
                launch(d,"runtime",None)
        d.tap.assert_not_called()

    def test_multiline_array_closing_bracket_is_not_a_new_console_message(self):
        raw='1.200 I chromium: [INFO:CONSOLE:10] "<<< fsm.readdirSync success: [\n1.200 I chromium:   "child/",\n1.200 I chromium:   "file.txt"\n1.200 I chromium: ] ", source: local (10)'
        result=fresh_messages(raw,"1.1")
        self.assertEqual(json.loads(result.split("success: ",1)[1]),["child/","file.txt"])

    def test_runtime_profiles_keep_identical_report_keys(self):
        from original_runtime import adapt
        for g in runtime():
            original = adapt(g)
            self.assertEqual((original.id,original.route), (g.id,g.route))
            self.assertEqual([s.name for s in original.steps], [s.name for s in g.steps])

    def test_original_log_keeps_event_and_registration_distinct(self):
        d=object.__new__(Device)
        d.runtime_profile="original"
        d._action_logs=Mock(return_value='>>> onError params: function  \n<<< onError event: {"message":"sentinel"}')
        self.assertEqual(d.logs(None),'onError params: function\nonError event: {"message":"sentinel"}')
        d.runtime_profile="plugin"
        self.assertEqual(d.logs(None),d._action_logs.return_value)

    def test_first_recent_uses_visual_order_and_pins_current_run(self):
        d = object.__new__(Device)
        d.guard = Mock()
        d.shell = Mock()
        def row(name, top):
            return (f'<node resource-id="home/sud_pink_home_layout_recent_download_content" bounds="[10,{top}][110,{top+40}]">'
                    f'<node resource-id="home/sud_pink_home_tv_game_name" text="{name}"/>'
                    '<node resource-id="home/sud_pink_home_tv_version_chip" text="v1"/></node>')
        def tree(top):
            return ('<hierarchy><node resource-id="home/sud_pink_home_recent_limit"/>'
                    + row("sud", 300) + row(top, 150) + '</hierarchy>')
        d.adb = Mock(return_value=tree("original"))
        self.assertEqual(d.open_first_recent(), "original v1")
        d.shell.assert_called_once_with("input", "tap", 60, 170)
        d.adb.return_value = tree("different")
        with self.assertRaises(Blocked):
            d.open_first_recent()
        self.assertEqual(d.shell.call_count, 1)

    def test_no_wireless_fallback_or_unauthorized(self):
        for text in [
            "abc device product:phone transport_id:1",
            "abc unauthorized usb:1 transport_id:2",
            "abc offline usb:1 transport_id:2",
            "abc device usb:1",
        ]:
            with self.subTest(text=text), self.assertRaises(Blocked):
                usb_transport(text)

    def test_wireless_discovery_suffix_is_part_of_serial(self):
        name = "adb-unit-demo (2)._adb-tls-connect._tcp"
        listed = f"{name} device product:phone transport_id:17"
        self.assertEqual((name, "17", "无线 ADB"), select_transport(listed, name))
        with self.assertRaises(Blocked):
            select_transport(listed, name.split()[0])

    def test_ambiguous_usb_fails_closed(self):
        phones = "a device usb:1 transport_id:2\nb device usb:2 transport_id:3"
        with self.assertRaises(Blocked):
            usb_transport(phones)
        self.assertEqual(("b", "3"), usb_transport(phones, "b"))

    def test_wireless_auto_and_explicit_selection(self):
        phone = "vivo._adb-tls-connect._tcp"
        wifi = phone + " device product:sample transport_id:8"
        usb = "wired device usb:1 transport_id:4"
        self.assertEqual(select_transport(wifi), (phone, "8", "无线 ADB"))
        self.assertEqual(select_transport(usb), ("wired", "4", "USB"))
        both = usb + "\n" + wifi
        with self.assertRaises(Blocked):
            select_transport(both)
        self.assertEqual(select_transport(both, phone), select_transport(wifi))
        self.assertEqual(select_transport(both, kind="USB"), select_transport(usb))
        self.assertEqual(select_transport(both, kind="无线 ADB"), select_transport(wifi))
        with self.assertRaises(Blocked):
            select_transport(both, phone, "USB")

    def test_wireless_endpoint_forms_and_offline_devices(self):
        for name in ("192.0.2.7:42503", "[2001:db8::7]:42503", "phone._adb-tls-connect._tcp."):
            with self.subTest(name=name):
                row = name + " device transport_id:8"
                self.assertEqual(select_transport(row), (name, "8", "无线 ADB"))
                with self.assertRaises(Blocked):
                    select_transport(row.replace(" device ", " offline "))
                with self.assertRaises(Blocked):
                    select_transport(row.replace(" device ", " unauthorized "))
        with self.assertRaises(Blocked):
            select_transport("emulator-5554 device transport_id:4")

    def test_two_buttons_with_same_text(self):
        rows = [dict(x=0.5, y=0.3, text="同步"), dict(x=0.5, y=0.8, text="同步")]
        with self.assertRaises(Blocked):
            match_row(rows, "同步", (0, 0, 1, 1))
        self.assertEqual(rows[1], match_row(rows, "同步", (0, 0.7, 1, 0.9)))
        self.assertIsNone(match_row(rows, "异步", (0, 0, 1, 1)))

    def test_old_and_malformed_lines_are_not_evidence(self):
        lines = '--------- beginning\n123.001 x: [CONSOLE] "success\n123.002 x: [CONSOLE] "failed'
        self.assertEqual("failed", fresh_messages(lines, "123.00100001"))
        self.assertEqual("", fresh_messages(lines, "124.000"))

    def test_continuation_stays_with_its_own_console_message(self):
        lines = '22.001 I chromium: [INFO:CONSOLE:5] "uploadFile success: {"Data":"reply\n22.001 I chromium: ok","StatusCode":200}\n22.001 I chromium: ", source: a.js\n22.002 I chromium: stale noise'
        self.assertIn('"StatusCode":200', fresh_messages(lines, "22.000"))
        self.assertNotIn("stale noise", fresh_messages(lines, "22.000"))

    def test_complete_is_not_success(self):
        d = object.__new__(Device)
        d.logs = Mock(return_value="getLocation complete")
        with self.assertRaises(Failed):
            d.expect_log(None, r"^getLocation success:", timeout=0)

    def test_missing_logs_are_blocked(self):
        d = object.__new__(Device)
        d.logs = Mock(return_value="")
        with self.assertRaises(Blocked):
            d.expect_log(None, r"^readFile success:", timeout=0)

    def test_false_is_evidence_of_failure(self):
        d = object.__new__(Device)
        d.logs = Mock(return_value="OnDemo return: False")
        with self.assertRaisesRegex(Failed, "False"):
            d.expect_log(None, r"^OnDemo return: True", timeout=0)

    def test_wrong_clipboard_value_is_not_a_readback(self):
        d = object.__new__(Device)
        d.logs = Mock(return_value='localStorage.getItem value: "old"')
        with self.assertRaises(Failed):
            d.expect_log(None, r'localStorage.getItem value: "new"', timeout=0)

    def test_process_replacement_invalidates_observation(self):
        d = object.__new__(Device)
        d.shell = Mock(return_value="124")
        with self.assertRaises(Blocked):
            d.logs(("123", "123.123"))

    def test_unexpected_foreground_stops_input(self):
        d = object.__new__(Device)
        d.activity = Mock(return_value="otherApp")
        d.shell = Mock()
        with self.assertRaises(Blocked):
            d.tap(0.5, 0.5)
        d.shell.assert_not_called()

    def test_wrong_demo_or_false_callback_cannot_pass(self):
        for body in [
            "[OpenPass API] sud.getZoneId => 失败",
            "[OpenPass API] sud.getZoneId => null",
            "[OpenPass API] sud.getZoneId => 正在加载",
            "sud.getZoneId => zoneId: cn",
        ]:
            d = object.__new__(Device)
            d.logs = Mock(return_value=body)
            d.expect_log = lambda mark, pattern: Device.expect_log(
                d, mark, pattern, timeout=0
            )
            with self.subTest(body=body), self.assertRaises(Failed):
                sud_response("getZoneId")(d, None)

    def test_atomic_json_is_parseable(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "report.json"
            save(p, {"v": 0})

            def write():
                for i in range(80):
                    save(p, {"v": i})

            t = threading.Thread(target=write)
            t.start()
            while t.is_alive():
                self.assertIn("v", json.loads(p.read_text()))
            t.join()
            self.assertEqual(79, json.loads(p.read_text())["v"])

    def test_video_ambiguous_controls_are_blocked(self):
        from scenarios import video_control

        d = Mock()
        d.screen.return_value = [
            {"x": 0.3, "y": 0.45, "text": "onEnded"},
            {"x": 0.3, "y": 0.61, "text": "onEnded"},
        ]
        with self.assertRaises(Blocked):
            video_control(d, "onEnded", ["onEnded"])
        d.tap.assert_not_called()

    def test_exit_needs_verified_card_layout(self):
        from scenarios import exit_game

        d = Mock()
        d.screen.return_value = [
            {"x": 0.5, "y": 0.11, "text": "基础/生命周期"},
            {"x": 0.3, "y": 0.59, "text": "点击退出小游戏"},
        ]
        with self.assertRaises(Blocked):
            exit_game(d, None)
        d.tap.assert_not_called()

    def test_cancel_cannot_use_another_transfers_button(self):
        from scenarios import cancel_transfer

        d = Mock()
        d.screen.return_value = [
            {"x": 0.32, "y": 0.35, "text": "上传"},
            {"x": 0.68, "y": 0.54, "text": "取消上传"},
        ]
        with self.assertRaises(Blocked):
            cancel_transfer(True)(d, None)
        d.shell.assert_not_called()

    def test_wireless_requires_the_exact_online_wireless_transport(self):
        from device import wireless_transport
        rows = "usb device usb:1 transport_id:5\nphone._adb-tls-connect._tcp device transport_id:6"
        self.assertEqual(wireless_transport(rows, "phone._adb-tls-connect._tcp")[1], "6")
        for serial in (None, "usb", "other._adb-tls-connect._tcp"):
            with self.subTest(serial=serial), self.assertRaises(Blocked):
                wireless_transport(rows, serial)

    def test_wallet_does_not_refund_previous_runs_or_another_bill(self):
        from wallet import WalletRun
        d, flow = Mock(), WalletRun()
        with self.assertRaises(Blocked):
            flow.refund(d, None)
        flow.debit_bill, flow.debit_cursor = "bill-A", ("123", "5")
        debit = "[OpenPass API] 调用 gameServer.coinDeduct\n[OpenPass API] gameServer.coinDeduct => 购买成功, billNo: bill-A, 余额: 97"
        for history in ("", debit.replace("bill-A", "bill-AB"), debit + "\n" + debit,
                        debit + "\n[OpenPass API] 调用 gameServer.coinRefund"):
            d.logs.return_value = history
            with self.subTest(history=history), self.assertRaises(Blocked):
                flow.refund(d, None)
        d.button.assert_not_called()

    def test_wallet_no_write_retry_on_failure_or_balance_mismatch(self):
        from unittest.mock import patch
        from wallet import WalletRun
        from device import Failed
        for response in ("赠送 100 币失败", "赠送成功，正在刷新游戏币余额..."):
            flow, d = WalletRun(), Mock()
            with patch("wallet.balance", return_value=10), patch("wallet.result", return_value=response), patch("wallet.time.sleep"):
                with self.assertRaises(Failed):
                    flow.present(d, None)
            self.assertEqual(d.button.call_count, 1)

    def test_failed_debit_without_bill_must_block_refund(self):
        from unittest.mock import patch
        from wallet import WalletRun
        from device import Failed
        flow, d = WalletRun(), Mock()
        flow.baseline = 0
        with patch("wallet.balance", return_value=100), patch("wallet.result", return_value="购买失败"):
            with self.assertRaises(Failed):
                flow.deduct(d, None)
        with self.assertRaises(Blocked):
            flow.refund(d, None)
        self.assertEqual(d.button.call_count, 1)

    def test_wallet_group_is_explicit_and_deltas_match(self):
        from unittest.mock import patch
        from suites import sud_wallet
        group = sud_wallet()[0]
        self.assertEqual([g.id for g in sud()].count(group.id), 1)
        self.assertNotIn(group.id, {g.id for g in sud() if g.route[:1] == ("API测试",)})
        self.assertEqual(len(group.steps), 3)
        d = Mock()
        d.logs.return_value = ("[OpenPass API] 调用 gameServer.coinDeduct\n"
                               "[OpenPass API] gameServer.coinDeduct => 购买成功, billNo: test-A, 余额: 117")
        with patch("wallet.balance", side_effect=[20, 120, 120, 117, 120]), patch(
            "wallet.result", side_effect=["赠送成功", "购买成功, billNo: test-A, 余额: 117", "退款成功, 余额: 120"]
        ):
            for step in group.steps:
                step.fn(d, None)
        self.assertEqual([c.args[0] for c in d.button.call_args_list],
                         ["赠送 100 币（测试）", "购买道具（扣 3 币）", "退回上次扣币"])

    def test_android_oracle_compares_values_and_flags_unreadable_fields(self):
        from system_info import compare
        expected = {"locationEnabled":"false","wifiEnabled":"true","deviceOrientation":"portrait"}
        self.assertIn("wifiEnabled",compare("getSystemSetting",expected,expected,"屏幕"))
        with self.assertRaisesRegex(Failed, "wifiEnabled=false"):
            compare("getSystemSetting",dict(expected,wifiEnabled="false"),expected,"屏幕")
        with self.assertRaisesRegex(Blocked,"wifiEnabled"):
            compare("getSystemSetting",{"locationEnabled":"false","deviceOrientation":"portrait"},expected,"屏幕")

    def test_ocr_only_uses_current_result_and_keeps_negative_values(self):
        from system_info import page_values
        headings = [{"y":.25,"text":"getSystemSetting"}]
        with self.assertRaises(Blocked):
            page_values(headings, "getSystemSetting")
        rows = headings + [{"y":.4,"text":"getSystemSetting result："},
                           {"y":.5,"text":'｛“WifiEn'}, {"y":.6,"text":'abled”：false，“LocationEnabled”：true｝'}]
        self.assertEqual(page_values(rows,"getSystemSetting"),{"wifiEnabled":"false","locationEnabled":"true"})
        with self.assertRaises(Failed):
            page_values([{"y":.5,"text":"getSystemSetting result:null"}],"getSystemSetting")

    def test_log_success_cannot_hide_ui_failure(self):
        import re
        d = Mock()
        d.expect_log.return_value = re.search(r" => (.+)", " => zoneId: cn")
        d.visible.side_effect = Failed("屏幕结果不符")
        with self.assertRaisesRegex(Failed,"屏幕"):
            sud_response("getZoneId")(d,None)
        d.visible.assert_called_once()

    def test_each_sensor_action_requires_log_and_screen(self):
        for group in runtime():
            if group.id in ("accel","gyro","motion","compass"):
                self.assertTrue(all(step.log and step.ui for step in group.steps))

    def test_real_payload_and_complete_are_distinct(self):
        from system_info import log_values
        self.assertIsNone(log_values("getSystemSetting complete", "getSystemSetting"))
        self.assertIsNone(log_values("getSystemInfoSync result: null", "getSystemInfo"))
        for text in ("getSystemSetting fail: {}", "SUD.getSystemSetting result: null"):
            with self.assertRaises(Failed):
                log_values(text,"getSystemSetting")
        with self.assertRaises(Blocked):
            log_values("getSystemSetting success: {broken}","getSystemSetting")
        log = '<<< getSystemSetting success: {\n  "WifiEnabled": false\n}'
        self.assertEqual(log_values(log,"getSystemSetting"), {"wifiEnabled":"false"})

    def test_matching_screen_still_fails_when_payload_differs(self):
        from unittest.mock import patch
        from system_info import system_result
        d=Mock()
        d.screen.return_value=[{"y":.35,"text":'getSystemSetting result: {"WifiEnabled":true,"LocationEnabled":false,"DeviceOrientation":"portrait"}'}]
        d.logs.return_value='getSystemSetting result: {"WifiEnabled":false,"LocationEnabled":false,"DeviceOrientation":"portrait"}'
        expected = {"wifiEnabled":"true","locationEnabled":"false","deviceOrientation":"portrait"}
        with patch("system_info.device_values",return_value=expected), self.assertRaisesRegex(Failed,"wifiEnabled=false"):
            system_result("getSystemSetting")(d,None)
        self.assertEqual(d.system_fields["wifiEnabled"], {"android":"true","screen":"true","log":"false"})

    def test_wallet_readback_requires_screen_and_log(self):
        from wallet import balance_value
        import re
        d = Mock()
        d.expect_log.return_value = re.search(r" => (.+)", " => 总余额: 103，赠送币: 100")
        d.visible.side_effect = Failed("未匹配")
        with self.assertRaisesRegex(Failed, "总余额与本次查询回调不符"):
            balance_value(d, None)
        d.visible.side_effect = None
        self.assertEqual(balance_value(d, None), 103)

    def test_android_scope_is_explicit(self):
        from system_info import FIELDS
        for name in ("getSystemInfo", "getSystemInfoSync", "getWindowInfo"):
            self.assertNotIn("pixelRatio",FIELDS[name])
            self.assertIn("statusBarHeight",FIELDS[name])
            self.assertIn("safeArea.top",FIELDS[name])
        self.assertEqual(set(FIELDS["getAppAuthorizeSetting"]), {"cameraAuthorized","microphoneAuthorized","locationAuthorized"})
        for g in sud():
            if g.id in ("catalog","ad","profile","games"):
                self.assertIn("首页导航", g.steps[0].log)
                self.assertTrue(g.steps[0].ui)

    def test_all_video_controls_check_the_fresh_log_and_page(self):
        for g in sud():
            if g.id in ("video", "video-listeners"):
                for action in g.steps:
                    with self.subTest(group=g.id, step=action.name):
                        self.assertTrue(action.log and action.ui)

    def test_catalog_integrity(self):
        for groups in (runtime(), sud()):
            self.assertEqual(len(groups), len({g.id for g in groups}))
            for group in groups:
                self.assertTrue(group.steps)
                for s in group.steps:
                    self.assertTrue(s.log or s.ui or s.fn)


if __name__ == "__main__":
    unittest.main()
