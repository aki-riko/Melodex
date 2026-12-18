"""汽水原生源的契约测试（不访问网络，不依赖 bdms.node）。

锁住三件事：
1. 签名服务未配置时必须**抛错**，不能静默返回空列表（空列表会被上层读成"没货"）；
2. 搜索响应解析：result_groups → entity.track、封面拼接、码率/大小、play_auth；
3. 取址选择：只认带 MainPlayUrl/BackupPlayUrl 的档位，取最高码率。
"""

from __future__ import annotations

import json
import unittest
from unittest import mock

from provider_bridge import soda_source


class FakeResponse:
    def __init__(self, payload=None, status_code=200, content=None):
        self._payload = payload
        self.status_code = status_code
        self.content = content if content is not None else (
            json.dumps(payload).encode() if payload is not None else b""
        )

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"status {self.status_code}")


class SodaSignerGuardTests(unittest.TestCase):
    def setUp(self):
        soda_source.reset_for_tests()

    def test_search_raises_when_signer_missing(self):
        with mock.patch.dict("os.environ", {}, clear=False):
            with mock.patch.dict("os.environ", {"MELODEX_SODA_SIGNER_URL": ""}):
                with self.assertRaises(soda_source.SodaSignerUnavailable) as caught:
                    soda_source.search("晴天", 5)
        self.assertIn("MELODEX_SODA_SIGNER_URL", str(caught.exception))

    def test_resolve_raises_when_signer_missing(self):
        with mock.patch.dict("os.environ", {"MELODEX_SODA_SIGNER_URL": ""}):
            with self.assertRaises(soda_source.SodaSignerUnavailable):
                soda_source.resolve_by_id("123")

    def test_signer_unavailable_is_a_value_error(self):
        # sidecar 只对 ValueError 回传 str(error); 必须让"未配置签名服务"的
        # 明确文案到达 Go/前端, 而不是变成笼统的 provider request failed。
        self.assertTrue(issubclass(soda_source.SodaSignerUnavailable, ValueError))


class SodaParsingTests(unittest.TestCase):
    def setUp(self):
        soda_source.reset_for_tests()
        patcher = mock.patch.dict(
            "os.environ",
            {"MELODEX_SODA_SIGNER_URL": "http://127.0.0.1:9", "MELODEX_SODA_SIGNER_TOKEN": "t"},
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(soda_source.reset_for_tests)
        self.device_patch = mock.patch.object(soda_source, "_fetch_device_id", return_value="dev123")
        self.device_patch.start()
        self.addCleanup(self.device_patch.stop)

    def test_search_maps_result_groups(self):
        search_payload = {
            "result_groups": [
                {
                    "data": [
                        {
                            "entity": {
                                "track": {
                                    "id": "7402972976926672911",
                                    "name": "晴天",
                                    "duration": 115440,
                                    "artists": [{"name": "某歌手"}, {"name": "另一位"}],
                                    "album": {
                                        "name": "晴天",
                                        "url_cover": {
                                            "urls": ["https://p3-luna.douyinpic.com/img/"],
                                            "uri": "tos-cn-v-abc",
                                        },
                                    },
                                }
                            }
                        }
                    ]
                }
            ]
        }
        detail_payload = {
            "track_player": {"url_player_info": "https://api.qishui.com/player-info"},
            "lyric": {"content": ""},
        }
        player_payload = {
            "Result": {
                "Data": {
                    "PlayInfoList": [
                        {"Format": "m4a", "Bitrate": 68228, "Size": 984193, "Duration": 115.4,
                         "MainPlayUrl": "https://cdn/low.m4a", "PlayAuth": "auth-low"},
                        {"Format": "m4a", "Bitrate": 320785, "Size": 4627493, "Duration": 115.4,
                         "MainPlayUrl": "https://cdn/high.m4a", "PlayAuth": "auth-high"},
                    ]
                }
            }
        }

        def fake_get_json(url):
            if "search/track" in url:
                return search_payload
            if "track_v2" in url:
                return detail_payload
            if "player-info" in url:
                return player_payload
            raise AssertionError(f"unexpected url {url}")

        with mock.patch.object(soda_source, "_get_json", side_effect=fake_get_json):
            songs = soda_source.search("晴天", 20)

        self.assertEqual(len(songs), 1)
        song = songs[0]
        self.assertEqual(song["id"], "7402972976926672911")
        self.assertEqual(song["name"], "晴天")
        self.assertEqual(song["artist"], "某歌手, 另一位")
        self.assertEqual(song["duration"], 115)
        self.assertEqual(song["bitrate"], 320)
        self.assertEqual(song["size"], 4627493)
        self.assertEqual(song["ext"], "m4a")
        self.assertEqual(song["url"], "https://cdn/high.m4a")
        self.assertEqual(song["extra"]["play_auth"], "auth-high")
        self.assertEqual(song["cover"], "https://p3-luna.douyinpic.com/img/tos-cn-v-abc~c5_500x500.webp")
        self.assertFalse(song["is_invalid"])
        self.assertEqual(song["source"], "soda")

    def test_search_keeps_metadata_when_resolve_fails(self):
        search_payload = {
            "result_groups": [
                {"data": [{"entity": {"track": {"id": "1", "name": "无地址", "duration": 1}}}]}
            ]
        }

        def fake_get_json(url):
            if "search/track" in url:
                return search_payload
            raise RuntimeError("upstream boom")

        with mock.patch.object(soda_source, "_get_json", side_effect=fake_get_json):
            songs = soda_source.search("x", 5)

        self.assertEqual(len(songs), 1)
        self.assertEqual(songs[0]["url"], "")
        self.assertTrue(songs[0]["is_invalid"])

    def test_best_play_info_skips_entries_without_url(self):
        entries = [
            {"Bitrate": 999999, "MainPlayUrl": "", "BackupPlayUrl": ""},
            {"Bitrate": 128000, "MainPlayUrl": "https://a"},
            {"Bitrate": 320000, "BackupPlayUrl": "https://b"},
        ]
        best = soda_source._best_play_info(entries)
        self.assertEqual(best["BackupPlayUrl"], "https://b")

    def test_best_play_info_returns_none_when_empty(self):
        self.assertIsNone(soda_source._best_play_info([]))
        self.assertIsNone(soda_source._best_play_info([{"Bitrate": 1}]))

    def test_sign_sends_user_agent_as_header_lines(self):
        captured = {}

        def fake_post(url, json=None, headers=None, timeout=None):
            captured["url"] = url
            captured["json"] = json
            captured["headers"] = headers
            return FakeResponse({"headers": {"X-Helios": "h", "X-Medusa": "m"}, "device_id": "dev123"})

        signed_headers = {"user-agent": "LunaPC/3.9.0(30090000)"}
        with mock.patch.object(soda_source._session, "post", side_effect=fake_post):
            result = soda_source._sign("https://api.qishui.com/x", signed_headers)

        self.assertTrue(captured["url"].endswith("/sign"))
        self.assertEqual(captured["json"]["url"], "https://api.qishui.com/x")
        self.assertEqual(
            captured["json"]["header_lines"],
            "user-agent\r\nLunaPC/3.9.0(30090000)",
        )
        self.assertEqual(captured["headers"]["X-Melodex-Signer-Token"], "t")
        self.assertEqual(result["X-Helios"], "h")
        self.assertEqual(result["X-Medusa"], "m")
        self.assertEqual(result["user-agent"], "LunaPC/3.9.0(30090000)")

    def test_get_json_decompresses_raw_gzip_body(self):
        import gzip

        class RawGzipResponse:
            content = gzip.compress(json.dumps({"ok": 1}).encode("utf-8"))

            def raise_for_status(self):
                return None

            def json(self):
                raise AssertionError("gzip body must be decompressed before json()")

        with mock.patch.object(soda_source, "_sign", return_value={}):
            with mock.patch.object(soda_source._session, "get", return_value=RawGzipResponse()):
                self.assertEqual(soda_source._get_json("https://api.qishui.com/x"), {"ok": 1})

    def test_sign_updates_cached_device_id_from_response(self):
        soda_source._device_id = "old-device"
        response = FakeResponse({"headers": {}, "device_id": "new-device"})
        with mock.patch.object(soda_source._session, "post", return_value=response):
            soda_source._sign("https://api.qishui.com/x", {"user-agent": "ua"})
        self.assertEqual(soda_source._device_id, "new-device")

    def test_resolve_by_id_returns_empty_on_upstream_error(self):
        with mock.patch.object(soda_source, "_get_json", side_effect=RuntimeError("boom")):
            self.assertEqual(soda_source.resolve_by_id("42"), {"url": "", "ext": ""})

    def test_fetch_lyric_returns_empty_on_upstream_error(self):
        with mock.patch.object(soda_source, "_get_json", side_effect=RuntimeError("boom")):
            self.assertEqual(soda_source.fetch_lyric("42"), "")

    def test_resolve_by_id_returns_play_auth(self):
        detail_payload = {"track_player": {"url_player_info": "https://player"}}
        player_payload = {
            "Result": {"Data": {"PlayInfoList": [
                {"Format": "m4a", "Bitrate": 1, "MainPlayUrl": "https://u", "PlayAuth": "auth"}
            ]}}
        }
        with mock.patch.object(
            soda_source, "_get_json", side_effect=[detail_payload, player_payload]
        ):
            resolved = soda_source.resolve_by_id("42")
        self.assertEqual(resolved["url"], "https://u")
        self.assertEqual(resolved["play_auth"], "auth")
        self.assertEqual(resolved["ext"], "m4a")


class SodaKrcLyricTests(unittest.TestCase):
    def test_krc_words_become_absolute_timestamps(self):
        krc = "[14690,6530]<0,210,0>故<210,200,0>事<920,370,0>的<1320,370,0>小<2160,210,0>黄"
        lrc = soda_source.krc_to_lrc(krc)
        self.assertEqual(
            lrc,
            "[00:14.690]故[00:14.900]事[00:15.610]的[00:16.010]小[00:16.850]黄",
        )

    def test_krc_plain_line_falls_back_to_line_lrc(self):
        lrc = soda_source.krc_to_lrc("[1000,2000]纯文本行")
        self.assertEqual(lrc, "[00:01.000]纯文本行")

    def test_krc_skips_unknown_lines_without_raising(self):
        lrc = soda_source.krc_to_lrc("不是歌词\n[5000,100]<0,50,0>好")
        self.assertEqual(lrc.splitlines()[0], "不是歌词")
        self.assertEqual(lrc.splitlines()[1], "[00:05.000]好")

    def test_krc_empty_content(self):
        self.assertEqual(soda_source.krc_to_lrc(""), "")


if __name__ == "__main__":
    unittest.main()
