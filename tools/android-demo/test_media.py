import re
import unittest
from unittest.mock import Mock, patch

from advertising import AdCase, locate_control
from device import Skipped, Blocked, Device, Failed, safe_to_repeat
from video_events import VideoEvents, event_pattern, playback_advanced, player_times


def row(text, x, y):
    return {"text": text, "x": x, "y": y}


class MediaEvidence(unittest.TestCase):
    def test_ad_chooses_button_inside_requested_section(self):
        rows = [
            row("Banner", 0.5, 0.5),
            row("创建广告", 0.28, 0.58),
            row("Interstitial", 0.5, 0.68),
            row("创建广告", 0.28, 0.76),
        ]
        self.assertEqual(0.76, locate_control(rows, "interstitial", "创建广告")[0]["y"])
        self.assertIsNone(locate_control(rows, "custom", "创建广告")[0])

    def test_rewarded_title_clipped_and_wrong_column(self):
        rows = [row("RewardedVide", 0.5, 0.57), row("创建广告", 0.74, 0.64)]
        self.assertIsNone(locate_control(rows, "rewardedVideo", "创建广告")[0])
        rows.append(row("创建广告", 0.28, 0.64))
        self.assertEqual(
            0.28, locate_control(rows, "rewardedVideo", "创建广告")[0]["x"]
        )

    def test_closed_interstitial_can_require_reload(self):
        case = AdCase("interstitial")
        d = Mock()
        error = '异步调用失败: {"errCode":-21001,"errMsg":"Ad is not ready. Call load before show."}'
        d.expect_log.return_value = {1: error}
        with self.assertRaises(Failed):
            case.result(d, None, "ad.show", "广告已显示")
        case.closed = True
        self.assertIn("-21001", case.result(d, None, "ad.show", "广告已显示"))
        with self.assertRaises(Skipped):
            case.close(d, None)
        d.expect_log.return_value = {1: error.replace("-21001", "-999")}
        with self.assertRaises(Failed):
            case.result(d, None, "ad.show", "广告已显示")

    def test_ad_loading_does_not_prove_show(self):
        def run_with(text):
            d = Mock()

            def read(_, pat, **opts):
                match = re.search(pat, text, re.M)
                if not match:
                    raise Failed("没有展示回执")
                return match

            d.expect_log.side_effect = read
            return AdCase("banner").result(d, None, "sud.createBannerAd", "广告已显示")

        for line in [
            "sud.createBannerAd => banner 广告加载中...",
            "ad.hide => banner 广告已显示",
            "sud.createBannerAd => gameBanner 广告已显示",
        ]:
            with self.subTest(line=line), self.assertRaises(Failed):
                run_with("[OpenPass API] " + line)
        with self.assertRaises(Blocked):
            run_with(
                "[OpenPass API] sud.createBannerAd => banner 广告加载失败: no fill"
            )
        self.assertEqual(
            "banner 广告已显示",
            run_with("[OpenPass API] sud.createBannerAd => banner 广告已显示"),
        )

    def test_video_requires_exact_event_not_registration(self):
        expression = event_pattern("Play")
        for text in (
            "[OpenPass API] video.play => 视频已开始播放",
            "[OpenPass API] video.onPlay => onPlay 监听已注册",
            "[OpenPass API] video.onPlay => 视频事件: Playing",
            "视频事件: Play",
        ):
            self.assertIsNone(re.search(expression, text, re.M))
        self.assertIsNotNone(
            re.search(
                expression, "[OpenPass API] video.onPause => 视频事件: Play", re.M
            )
        )

    def test_player_clock_must_show_nonzero_duration_on_same_row(self):
        self.assertIsNone(
            player_times([row("19:10", 0.1, 0.03), row("02:43", 0.63, 0.22)])
        )
        self.assertEqual(
            (3, 163), player_times([row("00:03", 0.26, 0.22), row("02:43", 0.63, 0.22)])
        )
        self.assertFalse(
            playback_advanced(
                "[OpenPass API] video.onPlay => 视频事件: TimeUpdate 200/163"
            )
        )
        self.assertTrue(
            playback_advanced(
                "[OpenPass API] video.onPlay => 视频事件: TimeUpdate 2.5/163"
            )
        )

    def test_unsubscribe_needs_positive_evidence_and_unbind(self):
        with self.assertRaises(Blocked):
            VideoEvents([]).silence(Mock(), None)

    def test_cancelled_events_reject_unrelated_logs_or_late_delivery(self):
        flow = VideoEvents([])
        flow.witness = {"Play", "Playing", "Pause", "RateChange", "TimeUpdate"}
        flow.unregistered = set(flow.witness)
        flow.marks = {
            key: ("pid", key) for key in ("off-play", "off-pause", "off-rate")
        }
        flow.acknowledgements = {key: "^receipt-" + key + "$" for key in flow.marks}
        d = Mock()
        with patch("video_events.time.sleep"):
            d.logs.return_value = "[OpenPass API] unrelated"
            with self.assertRaises(Blocked):
                flow.silence(d, None)
            d.logs.side_effect = lambda m: (
                "receipt-" + m[1] + "\n[OpenPass API] video.onPlay => 视频事件: Play"
            )
            with self.assertRaises(Failed):
                flow.silence(d, None)
            d.logs.side_effect = lambda m: "receipt-" + m[1]
            self.assertIn("5 个", flow.silence(d, None))

    def test_reconnect_repeats_only_reads(self):
        for args in [
            ("shell", "input", "tap", "10", "20"),
            ("shell", "wm", "size", "400x800"),
            ("reverse", "tcp:0", "tcp:8080"),
            ("shell", "settings", "put", "system", "x", "1"),
        ]:
            self.assertFalse(safe_to_repeat(args))
        for args in [
            ("shell", "dumpsys", "activity"),
            ("exec-out", "screencap", "-p"),
            ("logcat", "-d"),
            ("shell", "wm", "size"),
        ]:
            self.assertTrue(safe_to_repeat(args))

    def test_reconnect_requires_the_same_phone_and_never_replays_input(self):
        d = object.__new__(Device)
        d.connection = "无线 ADB"
        d.serial = "adb-unit._adb-tls-connect._tcp"
        d.hardware_id = "unit"
        input_cmd = ["shell", "input", "tap", "12", "34"]
        for args in (input_cmd, ["shell", "pidof", "-s", "example.demo.host"]):
            d.prefix = ["adb", "-t", "1"]

            def run(cmd, **options):
                if cmd == ["adb", "devices", "-l"]:
                    return d.serial + " device transport_id:2"
                if cmd[:3] == ["adb", "-t", "1"]:
                    raise Blocked("旧连接失效")
                if cmd[3:] == ["shell", "getprop", "ro.serialno"]:
                    return "unit"
                if cmd[3:] == input_cmd:
                    self.fail("重复发送了点击")
                return "123"

            with patch("device.command", side_effect=run):
                if args == input_cmd:
                    with self.assertRaisesRegex(Blocked, "未重复执行"):
                        d.adb(*args)
                else:
                    self.assertEqual("123", d.adb(*args))
            self.assertEqual(["adb", "-t", "2"], d.prefix)
