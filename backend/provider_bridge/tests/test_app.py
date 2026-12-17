import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from provider_bridge import app
from provider_bridge.app import search, song_to_payload


class FakeSong:
    def todict(self):
        return {
            "identifier": "0039MnYb0qxYhV",
            "song_name": "晴天",
            "singers": "周杰伦",
            "album": "叶惠美",
            "duration_s": 269,
            "file_size_bytes": 12345678,
            "bitrate": 320,
            "ext": "flac",
            "cover_url": "https://example.invalid/cover.jpg",
            "download_url": "https://example.invalid/audio.flac",
            "download_url_status": {"ok": True},
            "default_download_headers": {"Referer": "https://y.qq.com/"},
            "raw_data": {"play_auth": "soda-auth"},
            "lyric": "[00:00.00]晴天",
        }


class FakeClient:
    def __init__(self, **kwargs):
        self.kwargs = kwargs

    def search(self, keyword):
        if keyword != "周杰伦 晴天":
            raise AssertionError(keyword)
        return [FakeSong()]


class FailingClient:
    def __init__(self, **kwargs):
        pass

    def search(self, keyword):
        # 复现线上 apple 的真实报错(Apple 的 JWT 头变成 eyJ0 开头, 快照写死的 (?=eyJh) 匹配不到)
        raise AttributeError("'NoneType' object has no attribute 'group'")


class ConstructorFailingClient:
    """复现 apple 的真实情况: 快照在 __init__ 里就访问上游并抛异常。"""

    def __init__(self, **kwargs):
        raise AttributeError("'NoneType' object has no attribute 'group'")

    def search(self, keyword):  # pragma: no cover - 构造阶段就失败了
        return []


class ProviderBridgeTests(unittest.TestCase):
    def test_search_logs_failure_raised_during_client_construction(self):
        """构造阶段的失败也必须被记录 —— apple 就是死在 __init__ 的 _fetchtoken 上。"""
        with tempfile.TemporaryDirectory() as work_dir:
            with self.assertLogs("provider_bridge.app", level="WARNING") as captured:
                with self.assertRaises(AttributeError):
                    search(
                        {"source": "apple", "keyword": "晴天", "limit": 5, "cookie": ""},
                        client_factory=ConstructorFailingClient,
                        work_dir=work_dir,
                    )
        joined = "\n".join(captured.output)
        self.assertIn("apple", joined)
        self.assertIn("NoneType", joined)
        self.assertIn("eyJ0", joined)
        self.assertIn("AudioPrev", joined)

    def test_search_logs_source_failure_with_hint(self):
        """上游失效时必须留下"哪个源、为什么", 而不是只有一句 Python 异常名。"""
        with tempfile.TemporaryDirectory() as work_dir:
            with self.assertLogs("provider_bridge.app", level="WARNING") as captured:
                with self.assertRaises(AttributeError):
                    search(
                        {"source": "apple", "keyword": "晴天", "limit": 5, "cookie": ""},
                        client_factory=FailingClient,
                        work_dir=work_dir,
                    )
        joined = "\n".join(captured.output)
        self.assertIn("apple", joined)
        self.assertIn("晴天", joined)
        self.assertIn("NoneType", joined)
        # apple 的已知根因必须出现在日志里。
        self.assertIn("eyJ0", joined)
        self.assertIn("AudioPrev", joined)

    def test_search_does_not_swallow_unknown_source_failure(self):
        """未知源的失败也要照原样抛出(调用方仍按 502 处理), 只是多了一条带源名的日志。"""
        with tempfile.TemporaryDirectory() as work_dir:
            with self.assertLogs("provider_bridge.app", level="WARNING"):
                with self.assertRaises(AttributeError):
                    search(
                        {"source": "kugou", "keyword": "晴天", "limit": 5, "cookie": ""},
                        client_factory=FailingClient,
                        work_dir=work_dir,
                    )

    def test_song_mapping_preserves_playback_fields(self):
        song = song_to_payload(FakeSong(), "qq", 0)
        self.assertEqual(song["id"], "0039MnYb0qxYhV")
        self.assertEqual(song["duration"], 269)
        self.assertEqual(song["ext"], "flac")
        self.assertEqual(song["extra"]["has_lossless"], "1")
        self.assertIn("Referer", song["extra"]["download_headers"])
        self.assertEqual(song["extra"]["play_auth"], "soda-auth")


class BilibiliDisplayNameTests(unittest.TestCase):
    """Bilibili 歌名剥掉导出残留(只对 bilibili 源生效)。

    实测形态(2026-12-17 生产截图):
      《起蜂了》迪仔三角洲-studio_video_1797265164081-纯享版
      《蜂与你》纯享版-studio_video_1793156438498.mp4
    """

    @staticmethod
    def _song(name):
        return {
            "identifier": "123",
            "song_name": name,
            "singers": "UP主",
            "album": "BV1xx",
            "duration_s": 100,
            "ext": "m4a",
            "download_url": "https://example.invalid/a.m4a",
            "raw_data": {},
        }

    def test_trailing_studio_segment_removed(self):
        song = song_to_payload(self._song(
            "《起蜂了》迪仔三角洲-studio_video_1797265164081-纯享版"), "bilibili", 0)
        self.assertEqual(song["name"], "《起蜂了》迪仔三角洲纯享版")

    def test_trailing_mp4_removed(self):
        song = song_to_payload(self._song(
            "《蜂与你》纯享版-studio_video_1793156438498.mp4"), "bilibili", 0)
        self.assertEqual(song["name"], "《蜂与你》纯享版")

    def test_studio_before_mp4(self):
        """分隔符在前的形态: studio_video 段连同前面的 - 一起剥掉。"""
        song = song_to_payload(self._song(
            "《蜂与你》纯享版-studio_video_1793156438498.mp4"), "bilibili", 0)
        self.assertEqual(song["name"], "《蜂与你》纯享版")

    def test_studio_segment_midname(self):
        song = song_to_payload(self._song(
            "《起蜂了》迪仔三角洲-studio_video_1797265164081-纯享版"), "bilibili", 0)
        self.assertEqual(song["name"], "《起蜂了》迪仔三角洲纯享版")

    def test_case_insensitive_mp4(self):
        song = song_to_payload(self._song("某歌-studio_video_1.MP4"), "bilibili", 0)
        self.assertEqual(song["name"], "某歌")

    def test_other_sources_untouched(self):
        """同一首歌名走 qq/netease 必须原样保留(含 .mp4 与 studio 段)。"""
        raw_name = "某歌-studio_video_123.mp4"
        for source in ("qq", "netease", "kugou"):
            song = song_to_payload(self._song(raw_name), source, 0)
            self.assertEqual(song["name"], raw_name, source)

    def test_clean_name_untouched(self):
        song = song_to_payload(self._song("起蜂了"), "bilibili", 0)
        self.assertEqual(song["name"], "起蜂了")

    def test_degenerate_name_kept(self):
        """剥完为空时保留原名, 不得给出空名。"""
        song = song_to_payload(self._song("-studio_video_123"), "bilibili", 0)
        self.assertEqual(song["name"], "-studio_video_123")


class KugouOriginalSongTests(unittest.TestCase):
    """酷狗 isoriginal → extra["is_original"](只对 kugou 源生效)。

    快照把酷狗搜索响应的原始条目原样存进 raw_data['search'], isoriginal 在里面。
    实测(2026-12 直连 mobilecdn): 晴天/周杰伦=1; Live/童声版/改编/DJ版=0。

    ★ 0 同样不等于"别人翻唱": 「晴天 (Live) / 周杰伦」也是 0, 所以只认 1。
    """

    @staticmethod
    def _song(raw_search):
        return {
            "identifier": "abc123",
            "song_name": "晴天",
            "singers": "周杰伦",
            "album": "叶惠美",
            "duration_s": 269,
            "ext": "mp3",
            "download_url": "https://example.invalid/a.mp3",
            "raw_data": {"search": raw_search},
        }

    def test_isoriginal_one_marks_original(self):
        song = song_to_payload(self._song({"isoriginal": 1}), "kugou", 0)
        self.assertEqual(song["extra"].get("is_original"), "1")

    def test_zero_or_absent_does_not_mark(self):
        for value in (0, "0", 2, None, ""):
            song = song_to_payload(self._song({"isoriginal": value}), "kugou", 0)
            self.assertNotIn(
                "is_original", song["extra"],
                f"isoriginal={value!r} 不该写 is_original",
            )
        # raw_data 里没有 search(例如酷我/QQ 的形态)时同样不能炸。
        self.assertNotIn("is_original", song_to_payload(self._song(None), "kugou", 0)["extra"])

    def test_other_sources_ignore_kugou_field(self):
        """别的源即使 raw_data 里碰巧有 isoriginal, 也不该被当成酷狗的标记。"""
        song = song_to_payload(self._song({"isoriginal": 1}), "qq", 0)
        self.assertNotIn("is_original", song["extra"])

    def test_search_uses_whitelisted_source(self):
        with tempfile.TemporaryDirectory() as work_dir:
            result = search(
                {"source": "qq", "keyword": "周杰伦 晴天", "limit": 5, "cookie": "uin=1"},
                client_factory=FakeClient,
                work_dir=work_dir,
            )
            self.assertEqual(list(Path(work_dir).iterdir()), [])
        self.assertEqual(len(result["songs"]), 1)
        self.assertEqual(result["songs"][0]["source"], "qq")

    def test_search_rejects_unknown_source(self):
        with self.assertRaisesRegex(ValueError, "unsupported source"):
            search(
                {"source": "unknown", "keyword": "test"},
                client_factory=FakeClient,
                work_dir="provider-test-output",
            )


if __name__ == "__main__":
    unittest.main()


class SingleFlightTests(unittest.TestCase):
    """并发等价搜索只打一次上游。

    现场事故(2026-10): 前端搜索会并发发 type=song / lyric / album 三个请求, song 和
    lyric 的源集合重叠(qq/netease), 于是同一关键词在上游被查了 3 遍 —— 搜「亲爱的，
    热爱的」时 3 秒内 QQ 被搜 3 次(3.47s/4.19s/0.95s), 用户端到端 5s。
    """

    def test_concurrent_equivalent_searches_share_one_upstream_call(self):
        calls = []
        release = threading.Event()

        def slow_impl(payload, *, client_factory=None, work_dir):
            calls.append(payload["keyword"])
            release.wait(timeout=5)
            return {"songs": [{"id": "1", "name": "x"}]}

        payload = {"source": "qq", "keyword": "亲爱的，热爱的", "limit": 20, "search_type": 0}
        results = []

        def worker():
            results.append(app.search(dict(payload), work_dir="/tmp"))

        with mock.patch.object(app, "_search_impl", side_effect=slow_impl):
            threads = [threading.Thread(target=worker) for _ in range(3)]
            for thread in threads:
                thread.start()
            deadline = time.time() + 3
            while len(calls) < 1 and time.time() < deadline:
                time.sleep(0.01)
            time.sleep(0.15)
            release.set()
            for thread in threads:
                thread.join(timeout=5)

        self.assertEqual(len(calls), 1, "3 个并发等价请求只应打一次上游")
        self.assertEqual(len(results), 3, "所有等待者都必须拿到结果")
        for result in results:
            self.assertEqual(result["songs"][0]["id"], "1")

    def test_sequential_searches_are_not_cached(self):
        """合并只作用于"同一时刻重叠"的请求, 不能退化成搜索缓存。"""
        calls = []

        def impl(payload, *, client_factory=None, work_dir):
            calls.append(1)
            return {"songs": []}

        payload = {"source": "qq", "keyword": "晴天", "limit": 20, "search_type": 0}
        with mock.patch.object(app, "_search_impl", side_effect=impl):
            app.search(dict(payload), work_dir="/tmp")
            app.search(dict(payload), work_dir="/tmp")
        self.assertEqual(len(calls), 2, "先后两次搜索必须各打一次上游")

    def test_different_search_type_is_not_merged(self):
        calls = []

        def impl(payload, *, client_factory=None, work_dir):
            calls.append(payload["search_type"])
            return {"songs": []}

        with mock.patch.object(app, "_search_impl", side_effect=impl):
            app.search({"source": "qq", "keyword": "晴天", "limit": 20, "search_type": 0}, work_dir="/tmp")
            app.search({"source": "qq", "keyword": "晴天", "limit": 20, "search_type": 7}, work_dir="/tmp")
        self.assertEqual(sorted(calls), [0, 7], "不同 search_type 是不同请求, 不能合并")

    def test_error_propagates_to_waiters(self):
        release = threading.Event()
        attempts = []

        def failing(payload, *, client_factory=None, work_dir):
            attempts.append(1)
            release.wait(timeout=5)
            raise ValueError("upstream boom")

        errors = []

        def worker():
            try:
                app.search({"source": "qq", "keyword": "晴天", "limit": 20, "search_type": 0},
                           work_dir="/tmp")
            except ValueError as error:
                errors.append(str(error))

        with mock.patch.object(app, "_search_impl", side_effect=failing):
            threads = [threading.Thread(target=worker) for _ in range(3)]
            for thread in threads:
                thread.start()
            time.sleep(0.2)
            release.set()
            for thread in threads:
                thread.join(timeout=5)

        self.assertEqual(len(attempts), 1, "失败也只打一次上游")
        self.assertEqual(errors, ["upstream boom"] * 3, "错误必须传播给所有等待者")

    def test_injected_client_factory_bypasses_merge(self):
        """测试注入 factory 时不合并, 否则不同用例会互相串结果。"""
        calls = []

        class FakeClient:
            def __init__(self, **kwargs):
                pass

            def search(self, keyword):
                calls.append(keyword)
                return []

        with tempfile.TemporaryDirectory() as work_dir:
            for _ in range(2):
                app.search({"source": "qq", "keyword": "晴天", "limit": 5, "cookie": ""},
                           client_factory=FakeClient, work_dir=work_dir)
        self.assertEqual(len(calls), 2, "带 client_factory 的调用不参与合并")

class ResolveDispatchTests(unittest.TestCase):
    """按 ID 取址的分发契约。

    事故背景(2026-12 生产): 歌单/专辑批量下载把"取一首歌的地址"退化成一次关键词
    搜索, 几秒内十几条搜索被上游限流, 部分歌下载失败。按 ID 取址后必须:
      · qq / netease 分发到各自的原生解析;
      · 失败只回空 url(由 Go 回退搜索), 不能在 sidecar 抛错;
      · 不支持的源明确拒绝, 避免悄悄返回空。
    """

    def test_qq_dispatch_uses_native_resolver_and_returns_refreshed_cookie(self):
        def fake_resolve(mid, cookie, *, refreshed_cookie_sink=None):
            self.assertEqual(mid, "0025NhlN2yWrP4")
            self.assertEqual(cookie, "qm_keyst=old")
            if refreshed_cookie_sink is not None:
                refreshed_cookie_sink["cookie"] = "qm_keyst=fresh"
            return {"url": "https://ws.stream.qqmusic.qq.com/x.m4a", "ext": "m4a"}

        with mock.patch.object(app.qq_source, "resolve_by_mid", side_effect=fake_resolve) as patched:
            result = app.resolve({"source": "qq", "id": "0025NhlN2yWrP4", "cookie": "qm_keyst=old"})
        patched.assert_called_once()
        self.assertEqual(result["url"], "https://ws.stream.qqmusic.qq.com/x.m4a")
        self.assertEqual(result["ext"], "m4a")
        self.assertEqual(result["refreshed_cookie"], "qm_keyst=fresh")

    def test_netease_dispatch_uses_native_resolver(self):
        with mock.patch.object(
            app.netease_source, "resolve_by_id",
            return_value={"url": "https://m701.music.126.net/x.flac", "ext": "flac"},
        ) as patched:
            result = app.resolve({"source": "netease", "id": "28748583"})
        patched.assert_called_once_with("28748583", "")
        self.assertEqual(result["url"], "https://m701.music.126.net/x.flac")
        self.assertEqual(result["ext"], "flac")

    def test_resolve_failure_returns_empty_url_instead_of_raising(self):
        with mock.patch.object(app.qq_source, "resolve_by_mid", return_value={}):
            result = app.resolve({"source": "qq", "id": "unknown"})
        self.assertEqual(result["url"], "")
        self.assertEqual(result["ext"], "")

    def test_unsupported_source_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "not supported"):
            app.resolve({"source": "kugou", "id": "hash"})

    def test_missing_id_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "requires source and id"):
            app.resolve({"source": "qq", "id": ""})
