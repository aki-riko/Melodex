"""Bilibili 原生搜索/取址实现的测试。

响应形状全部取自对真实接口的实测(2026-12-17, 匿名):
    api.bilibili.com/x/web-interface/search/type?search_type=video
        -> {"code":0,"data":{"result":[{"bvid","title","author","pic","duration",...}]}}
    api.bilibili.com/x/web-interface/view?bvid=
        -> {"code":0,"data":{"title","pages":[{"cid","part","duration"}]}}
    api.bilibili.com/x/player/playurl?fnval=16&bvid=&cid=
        -> {"code":0,"data":{"timelength","dash":{"audio":[{"bandwidth","baseUrl"}],
            "flac":null,"dolby":{"type":0,"audio":null}}}}

关键现实约束(本实现的全部存在理由):
  - 快照对**每个分P**串行打 view + playurl + 一次探活, 20 条结果远超扇出预算;
    实测用户只勾 bilibili 时前台恒 0 首, "放一会儿"再搜才命中后台补齐的缓存。
  - `search_type=music` 匿名回 `-1200 被降级过滤的请求`, 必须用 `video`。
  - **无 buvid cookie 时间歇性 412 + HTML 错误页**(实测 3 次里 2 次);
    先取首页 buvid3 再带 cookie 打, 4/4 全部 200。
  - `cid` 传错回 `-404 啥都木有`; 音频只在 `dash.audio[]`(flac/dolby 匿名恒空)。
"""

import unittest
from unittest import mock

from provider_bridge import app as bridge_app
from provider_bridge import bilibili_source


SEARCH_PAYLOAD = {
    "code": 0,
    "message": "OK",
    "data": {
        "result": [
            {
                "bvid": "BV1test00001",
                "aid": 1,
                "title": '<em class="keyword">周杰伦</em> - <em class="keyword">晴天</em>MV',
                "author": "zyl2012_音乐无限",
                "pic": "//i1.hdslb.com/bfs/archive/abc.jpg",
                "duration": "5:17",
                "type": "video",
            },
            {
                # 导出残留形态: 分P名就是导出文件名(用户 2026-12-17 报的那条)。
                "bvid": "BV1test00002",
                "title": "《蜂与你》纯享版",
                "author": "绿云as",
                "pic": "//i2.hdslb.com/bfs/archive/def.jpg",
                "duration": "4:29",
                "pages": [{"cid": 42, "part": "《蜂与你》纯享版-studio_video_1793156438498.mp4"}],
            },
            {
                # 没有 bvid 的脏条目必须被丢掉(点不动的死卡片)。
                "title": "无 bvid",
                "author": "x",
                "duration": "1:00",
            },
        ],
    },
}

VIEW_PAYLOAD_BEE = {
    "code": 0,
    "data": {
        "title": "《蜂与你》纯享版",
        "pages": [
            {"cid": 42, "part": "《蜂与你》纯享版-studio_video_1793156438498.mp4", "duration": 269},
        ],
    },
}

PLAYURL_PAYLOAD_BEE = {
    "code": 0,
    "data": {
        "timelength": 268000,
        "dash": {
            "audio": [{"bandwidth": 120000, "codecs": "mp4a.40.2", "baseUrl": "https://cdn.invalid/bee.m4s"}],
        },
    },
}

VIEW_PAYLOAD = {
    "code": 0,
    "data": {
        "title": "周杰伦 - 晴天MV",
        "pages": [
            {"cid": 424242, "part": "周杰伦 - 晴天MV", "duration": 317},
        ],
    },
}

PLAYURL_PAYLOAD = {
    "code": 0,
    "data": {
        "timelength": 268701,
        "dash": {
            "flac": None,
            "dolby": {"type": 0, "audio": None},
            "audio": [
                {"bandwidth": 38231, "codecs": "mp4a.40.5", "baseUrl": "https://cdn.invalid/low.m4s"},
                {"bandwidth": 169316, "codecs": "mp4a.40.2", "baseUrl": "https://cdn.invalid/high.m4s"},
                {"bandwidth": 84710, "codecs": "mp4a.40.2", "baseUrl": "https://cdn.invalid/mid.m4s"},
            ],
        },
    },
}


class _FakeResponse:
    def __init__(self, payload):
        self._payload = payload

    def raise_for_status(self):
        return None

    @property
    def content(self):
        import json

        return json.dumps(self._payload).encode("utf-8")


class _FakeSession:
    """按 URL 分派响应; 记录所有请求以便断言"只打了该打的那几次"。

    ★ 值既可以是单个 payload, 也可以是 `callable(url) -> payload`:
    view/playurl 的响应**按 bvid/cid 而变**, 用固定值会让两个投稿拿到同一份数据
    (踩过: 第二条结果的名字变成了第一条的)。
    """

    def __init__(self, routes):
        self.routes = routes
        self.requests = []
        self.headers = {}

    def _dispatch(self, url):
        self.requests.append(url)
        for prefix, target in self.routes.items():
            if url.startswith(prefix):
                return _FakeResponse(target(url) if callable(target) else target)
        raise AssertionError(f"unexpected url: {url}")

    def get(self, url, **kwargs):
        return self._dispatch(url)

    def request(self, method, url, **kwargs):
        # PlatformHTTP 走 session.request; 这里转成同一套分派。
        return self._dispatch(url)


class BilibiliPureFunctionTests(unittest.TestCase):
    def test_clean_text_strips_highlight_and_entities(self):
        self.assertEqual(
            bilibili_source.clean_text('<em class="keyword">周杰</em>伦 &quot;x&quot; &amp; y'),
            '周杰伦 "x" & y',
        )

    def test_display_name_strips_export_residue(self):
        self.assertEqual(
            bilibili_source.display_name("《蜂与你》纯享版-studio_video_1793156438498.mp4"),
            "《蜂与你》纯享版",
        )
        self.assertEqual(
            bilibili_source.display_name("（纯净版）《起蜂了》迪仔三角洲-studio_video_1797265164081.mp4"),
            "（纯净版）《起蜂了》迪仔三角洲",
        )

    def test_display_name_keeps_degenerate_input(self):
        """剥完为空时保留原名 —— 宁可丑名, 不可空名。"""
        self.assertEqual(bilibili_source.display_name("-studio_video_123"), "-studio_video_123")
        self.assertEqual(bilibili_source.display_name(""), "")

    def test_episode_name_joins_only_when_different(self):
        self.assertEqual(bilibili_source._episode_name("起蜂了", "起蜂了"), "起蜂了")
        self.assertEqual(bilibili_source._episode_name("起蜂了", "纯享版"), "起蜂了-纯享版")
        self.assertEqual(bilibili_source._episode_name("起蜂了", ""), "起蜂了")

    def test_duration_parsing(self):
        self.assertEqual(bilibili_source._duration_seconds("5:17"), 317)
        self.assertEqual(bilibili_source._duration_seconds("1:02:03"), 3723)
        self.assertEqual(bilibili_source._duration_seconds("bad"), 0)
        self.assertEqual(bilibili_source._duration_seconds(""), 0)

    def test_cover_url_normalizes_protocol_relative(self):
        self.assertEqual(
            bilibili_source._cover_url("//i1.hdslb.com/x.jpg"),
            "https://i1.hdslb.com/x.jpg",
        )
        self.assertEqual(bilibili_source._cover_url(""), "")
        self.assertEqual(bilibili_source._cover_url("https://x/y.jpg"), "https://x/y.jpg")

    def test_pick_audio_takes_highest_bandwidth(self):
        """flac/dolby 匿名恒空, 只能从 dash.audio 里挑最高档。"""
        picked = bilibili_source._pick_audio(PLAYURL_PAYLOAD["data"]["dash"])
        self.assertEqual(picked["url"], "https://cdn.invalid/high.m4s")
        self.assertEqual(picked["bandwidth"], 169316)

    def test_pick_audio_degrades(self):
        self.assertEqual(bilibili_source._pick_audio({"flac": None, "audio": []}), {})
        self.assertEqual(bilibili_source._pick_audio(None), {})
        self.assertEqual(bilibili_source._pick_audio({"audio": [{"bandwidth": 1}]}), {})

    def test_pick_audio_prefers_flac_over_higher_bandwidth_lossy(self):
        """★ 无损档优先于有损档 —— 这是"登录后音质有没有变"的全部所在。

        实测(2026-12-17, Hi-Res 投稿 BV1BZbSzZEGT): 登录态 flac 声明 3154kbps、
        匿名恒空; 有损档两侧都是 184kbps。所以挑档必须按**档位优先级**,
        漏掉 flac 就等于"登录了音质没变"。
        """
        picked = bilibili_source._pick_audio({
            "flac": {"audio": {"baseUrl": "https://cdn.invalid/lossless.m4a", "bandwidth": 3154000}},
            "audio": [
                {"baseUrl": "https://cdn.invalid/low.m4s", "bandwidth": 38231},
                {"baseUrl": "https://cdn.invalid/high.m4s", "bandwidth": 184000},
            ],
        })
        self.assertEqual(picked["tier"], "flac")
        self.assertEqual(picked["url"], "https://cdn.invalid/lossless.m4a")
        self.assertEqual(picked["bandwidth"], 3154000)

    def test_pick_audio_falls_back_when_flac_absent(self):
        """匿名时 flac 恒空 —— 必须退回有损档而不是返回空。"""
        picked = bilibili_source._pick_audio({
            "flac": None,
            "dolby": {"type": 0, "audio": None},
            "audio": [{"baseUrl": "https://cdn.invalid/high.m4s", "bandwidth": 184000}],
        })
        self.assertEqual(picked["tier"], "audio")
        self.assertEqual(picked["url"], "https://cdn.invalid/high.m4s")

    def test_pick_audio_accepts_list_shaped_nodes(self):
        """flac/dolby 的 audio 既可能是对象也可能是数组, 两种都要认。"""
        picked = bilibili_source._pick_audio({
            "flac": {"audio": [
                {"baseUrl": "https://cdn.invalid/a.m4a", "bandwidth": 1000},
                {"baseUrl": "https://cdn.invalid/b.m4a", "bandwidth": 2000},
            ]},
        })
        self.assertEqual(picked["tier"], "flac")
        self.assertEqual(picked["url"], "https://cdn.invalid/b.m4a")

    def test_pick_audio_prefers_dolby_over_lossy(self):
        picked = bilibili_source._pick_audio({
            "flac": None,
            "dolby": {"audio": {"baseUrl": "https://cdn.invalid/dolby.m4a", "bandwidth": 320000}},
            "audio": [{"baseUrl": "https://cdn.invalid/high.m4s", "bandwidth": 184000}],
        })
        self.assertEqual(picked["tier"], "dolby")


class BilibiliLosslessTierTests(unittest.TestCase):
    """has_lossless 必须按**档位**判, 不能按扩展名。

    实测(2026-12-17): flac 档的容器是 m4a(ffprobe format_name=mov,mp4,m4a...
    codec=flac/96kHz/24bit)。按扩展名判会把它当成有损 —— 而这个标记决定
    "服务器副本是否值得被在线无损替换"(stream_quality.go), 漏标会让早年的
    128k 副本永久压过后来能取到的无损。
    """

    @staticmethod
    def _item():
        return {"bvid": "BV1t", "title": "歌", "author": "a", "pic": "", "duration": "3:00"}

    def test_flac_tier_marks_lossless_despite_m4a_extension(self):
        payload = bilibili_source.build_payload(
            self._item(),
            {"url": "https://cdn.invalid/x.m4a", "ext": "m4a", "tier": "flac",
             "duration": 180, "bitrate": 3154, "cid": 1},
            0,
        )
        self.assertEqual(payload["extra"]["has_lossless"], "1")
        # 扩展名如实报容器格式, 不假装 flac。
        self.assertEqual(payload["ext"], "m4a")

    def test_lossy_tier_not_marked(self):
        payload = bilibili_source.build_payload(
            self._item(),
            {"url": "https://cdn.invalid/x.m4s", "ext": "m4a", "tier": "audio",
             "duration": 180, "bitrate": 184, "cid": 1},
            0,
        )
        self.assertNotIn("has_lossless", payload["extra"])

    def test_dolby_tier_not_marked_lossless(self):
        """杜比是有损编码, 不算无损。"""
        payload = bilibili_source.build_payload(
            self._item(),
            {"url": "https://cdn.invalid/x.m4a", "ext": "m4a", "tier": "dolby",
             "duration": 180, "bitrate": 320, "cid": 1},
            0,
        )
        self.assertNotIn("has_lossless", payload["extra"])


class BilibiliSearchTests(unittest.TestCase):
    @staticmethod
    def _view_for(url):
        """view 响应按 bvid 分派(两个投稿的标题/分P名不同)。"""
        if "BV1test00002" in url:
            return VIEW_PAYLOAD_BEE
        return VIEW_PAYLOAD

    @staticmethod
    def _playurl_for(url):
        """playurl 响应按 cid 分派; 时长必须与该 P 对应。

        ★ 用 `cid=42&` 而不是 `cid=42`: 后者会把 `cid=424242` 也匹配上。
        """
        if "cid=42&" in url:
            return PLAYURL_PAYLOAD_BEE
        return PLAYURL_PAYLOAD

    def _session(self):
        return _FakeSession({
            bilibili_source.SEARCH_URL: SEARCH_PAYLOAD,
            bilibili_source.VIEW_URL: self._view_for,
            bilibili_source.PLAYURL_URL: self._playurl_for,
        })

    def test_search_returns_clean_names_and_real_urls(self):
        session = self._session()
        bilibili_source._buvid_session = session  # 跳过取 buvid
        try:
            songs = bilibili_source.search("蜂与你", 20, session=session)
        finally:
            bilibili_source._buvid_session = None

        # 无 bvid 的脏条目被丢掉。
        self.assertEqual(len(songs), 2)
        by_id = {song["id"]: song for song in songs}
        # 导出残留在**构造时**就被剥掉(不等 Go 侧兜底)。
        self.assertEqual(by_id["BV1test00002"]["name"], "《蜂与你》纯享版")
        # 高亮标签被剥掉。
        self.assertEqual(by_id["BV1test00001"]["name"], "周杰伦 - 晴天MV")
        # 取到的是最高码率直链, 按 m4a 上报。
        self.assertEqual(by_id["BV1test00001"]["url"], "https://cdn.invalid/high.m4s")
        self.assertEqual(by_id["BV1test00001"]["ext"], "m4a")
        self.assertFalse(by_id["BV1test00001"]["is_invalid"])
        # 时长按 playurl 的 timelength(比搜索里的 "5:17" 更准)。
        self.assertEqual(by_id["BV1test00001"]["duration"], 268)
        # 链接指向投稿页。
        self.assertEqual(by_id["BV1test00001"]["link"], "https://www.bilibili.com/video/BV1test00001")

    def test_multi_part_id_stays_stable_when_one_episode_fails(self):
        """多 P 投稿某个分 P 取址失败时, 其余分 P 的 ID 仍须用 bvid-cid(不能退化成 bvid)。"""
        view = {
            "code": 0,
            "data": {
                "title": "合集",
                "pages": [
                    {"cid": 101, "part": "P1"},
                    {"cid": 102, "part": "P2"},
                ],
            },
        }

        def playurl(url):
            if "cid=102" in url:
                raise RuntimeError("transient playurl failure")
            return {
                "code": 0,
                "data": {
                    "timelength": 100000,
                    "dash": {"audio": [{"bandwidth": 128000, "baseUrl": "https://cdn.invalid/p1.m4s"}]},
                },
            }

        session = _FakeSession({
            bilibili_source.SEARCH_URL: {"code": 0, "data": {"result": [
                {"bvid": "BV1multi", "title": "合集", "author": "UP主", "duration": "3:20"},
            ]}},
            bilibili_source.VIEW_URL: view,
            bilibili_source.PLAYURL_URL: playurl,
        })
        songs = bilibili_source.search("合集", 5, session=session)
        self.assertEqual(len(songs), 1)
        self.assertEqual(songs[0]["id"], "BV1multi-101")

    def test_search_marks_unresolvable_as_invalid(self):
        """取不到地址的歌必须 is_invalid, 不能假装可播。"""
        session = _FakeSession({
            bilibili_source.SEARCH_URL: {"code": 0, "data": {"result": [
                {"bvid": "BV1x", "title": "歌", "author": "a", "duration": "3:00"},
            ]}},
            bilibili_source.VIEW_URL: {"code": -404, "message": "啥都木有", "data": {}},
        })
        songs = bilibili_source.search("歌", 5, session=session)
        self.assertEqual(len(songs), 1)
        self.assertTrue(songs[0]["is_invalid"])
        self.assertEqual(songs[0]["url"], "")

    def test_nonzero_code_raises_instead_of_empty(self):
        """★ 空列表会被上层读成"这个关键词没货", 必须抛错保留真实原因。"""
        session = _FakeSession({
            bilibili_source.SEARCH_URL: {"code": -1200, "message": "被降级过滤的请求", "data": {}},
        })
        with self.assertRaises(ValueError) as ctx:
            bilibili_source.search("歌", 5, session=session)
        self.assertIn("-1200", str(ctx.exception))

    def test_search_records_status(self):
        session = self._session()
        bilibili_source._status.clear()
        bilibili_source.search("蜂与你", 20, session=session)
        snapshot = bilibili_source.status()
        self.assertEqual(snapshot["keyword"], "蜂与你")
        self.assertEqual(snapshot["candidates"], 2)
        self.assertEqual(snapshot["playable"], 2)


class BilibiliBuvidTests(unittest.TestCase):
    """风控绕绕: 无 buvid 间歇 412, 取一次首页 cookie 后稳定。"""

    def test_extract_buvid_cookie_only_whitelisted_names(self):
        class _Cookies:
            def items(self):
                return [("buvid3", "abc"), ("sessdata", "SECRET"), ("b_nut", "1")]

        class _Response:
            cookies = _Cookies()

        extracted = bilibili_source._extract_buvid_cookie(_Response())
        self.assertIn("buvid3=abc", extracted)
        self.assertIn("b_nut=1", extracted)
        # 会话凭据不回传: 请求指纹更小。
        self.assertNotIn("sessdata", extracted)

    def test_search_client_with_explicit_session_passes_through(self):
        """★ 显式给了 session 就**完全照它走**(测试打桩/复用外部会话), 不叠 buvid。

        这是有意的:调用方给 session 就意味着它自己管凭据。
        """
        session = _FakeSession({})
        client = bilibili_source.search_client("uid=999", session)
        self.assertIs(client.session, session)
        self.assertEqual(client.cookie, "uid=999")

    def test_buvid_session_is_merged_with_user_cookie(self):
        """★ 走进程内 buvid 会话时, 用户 cookie 必须与 buvid **合并**。

        PlatformHTTP 的会话 cookie 会覆盖调用方传的 Cookie 头 —— 只传用户 cookie
        就把 buvid 丢了(那正是 412 风控的成因), 只传 buvid 就丢了登录态。
        """
        session = _FakeSession({})
        session.headers["Cookie"] = "buvid3=abc"
        with mock.patch.object(bilibili_source, "buvid_session", return_value=session):
            client = bilibili_source.search_client("uid=999")
        self.assertIs(client.session, session)
        self.assertIn("buvid3=abc", client.cookie)
        self.assertIn("uid=999", client.cookie)

    def test_search_client_without_session_uses_buvid(self):
        session = _FakeSession({})
        with mock.patch.object(bilibili_source, "buvid_session", return_value=session):
            client = bilibili_source.search_client("")
        self.assertIs(client.session, session)

    def test_buvid_failure_does_not_raise(self):
        """取不到 buvid 时照常返回客户端, 由 search 的异常路径如实上报 —— 不吞失败。"""
        with mock.patch.object(bilibili_source.requests.Session, "get", side_effect=OSError("网络不可达")):
            with mock.patch.object(bilibili_source, "_buvid_session", None):
                client = bilibili_source.search_client("")
        self.assertIsNotNone(client)


class BilibiliAppWiringTests(unittest.TestCase):
    """app.py 必须真的把 bilibili 路由到原生实现。"""

    def test_native_search_is_dispatched(self):
        native = [{
            "id": "BV1x", "name": "歌", "artist": "a", "album": "BV1x", "album_id": "",
            "duration": 100, "size": 0, "bitrate": 0, "source": "bilibili",
            "url": "https://cdn.invalid/x.m4s", "ext": "m4a", "cover": "", "link": "",
            "extra": {"_rank": "0"}, "is_invalid": False, "is_vip": False,
        }]
        with mock.patch.object(bilibili_source, "search", return_value=native) as search:
            result = bridge_app.search(
                {"source": "bilibili", "keyword": "歌", "limit": 20, "cookie": ""},
                work_dir=".",
            )
        self.assertEqual(result["songs"], native)
        search.assert_called_once_with("歌", 20, cookie="")

    def test_native_source_is_registered(self):
        """bilibili 仍留在 SOURCE_CLASSES(快照兜底), 但原生优先。"""
        self.assertIn("bilibili", bridge_app.SOURCE_CLASSES)


if __name__ == "__main__":
    unittest.main()