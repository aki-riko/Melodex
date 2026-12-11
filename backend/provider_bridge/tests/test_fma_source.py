"""FMA(Free Music Archive)原生搜索/取址的测试。

页面结构取自 2026-12-11 对真实站点的抓取:

  搜索页 GET /search?quicksearch=love&pageSize=20&page=1
    每行内嵌 data-track-info='{"id","url","title","artistName","downloadUrl",...}'
    (搜索页**没有** fileUrl; downloadUrl 需要登录, 302 到 /login)
  曲目页 GET /music/<artist>/<album>/<track>/
    同一段 JSON 多出 fileUrl -> files.freemusicarchive.org/... (实测 206 + audio/mpeg)

这里用的 HTML 片段逐字来自真实响应, 只是把数量截短。
"""

import json
import unittest
from unittest import mock

from provider_bridge import app as bridge_app
from provider_bridge import fma_source


SEARCH_HTML = """
<div class="ptxt3">
  <span class="playlink" data-track-info='{"id":"100408","handle":"02_Electrolytes_in_the_Brine","url":"https:\\/\\/freemusicarchive.org\\/music\\/Normal_Love\\/Survival_Tricks\\/02_Electrolytes_in_the_Brine\\/","title":"Electrolytes in the Brine","artistName":"Normal Love","artistUrl":"https:\\/\\/freemusicarchive.org\\/music\\/Normal_Love\\/","playbackUrl":"https:\\/\\/freemusicarchive.org\\/track\\/02_Electrolytes_in_the_Brine\\/stream\\/","downloadUrl":"https:\\/\\/freemusicarchive.org\\/track\\/02_Electrolytes_in_the_Brine\\/download\\/"}'>
  </span>
  <span class="ptxt3">04:49</span>
</div>
<div class="ptxt3">
  <span class="playlink" data-track-info='{"id":"229900","handle":"turn-it-up","url":"https:\\/\\/freemusicarchive.org\\/music\\/love-666\\/\\/turn-it-up\\/","title":"Turn It Up","artistName":"Love 666","artistUrl":"https:\\/\\/freemusicarchive.org\\/music\\/love-666\\/","playbackUrl":"https:\\/\\/freemusicarchive.org\\/track\\/turn-it-up\\/stream\\/","downloadUrl":"https:\\/\\/freemusicarchive.org\\/track\\/turn-it-up\\/download\\/"}'>
  </span>
  <span class="ptxt3">06:07</span>
</div>
"""

TRACK_HTML = """
<div data-track-info='{"id":100408,"handle":"02_Electrolytes_in_the_Brine","url":"https:\\/\\/freemusicarchive.org\\/music\\/Normal_Love\\/Survival_Tricks\\/02_Electrolytes_in_the_Brine\\/","title":"Electrolytes in the Brine","artistName":"Normal Love","artistUrl":"https:\\/\\/freemusicarchive.org\\/music\\/Normal_Love\\/","albumTitle":"Survival Tricks","playbackUrl":"https:\\/\\/freemusicarchive.org\\/track\\/02_Electrolytes_in_the_Brine\\/stream\\/","downloadUrl":"https:\\/\\/freemusicarchive.org\\/track\\/02_Electrolytes_in_the_Brine\\/download\\/","fileName":"Normal_Love_-_02_-_Electrolytes_in_the_Brine.mp3","fileUrl":"https:\\/\\/files.freemusicarchive.org\\/storage-freemusicarchive-org\\/music\\/ccCommunity\\/Normal_Love\\/Survival_Tricks\\/Normal_Love_-_02_-_Electrolytes_in_the_Brine.mp3"}'>
</div>
<img src="https://freemusicarchive.org/image/?file=images%2Falbum%2FNormal_Love_-_Survival_Tricks.jpg&width=290&height=290&type=album">
"""


class FakeResponse:
    def __init__(self, text="", status_code=200, payload=None):
        self.text = text
        self.status_code = status_code
        self._payload = payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise fma_source.requests.HTTPError(f"HTTP {self.status_code}")

    def json(self):
        return self._payload


class FakeSession:
    def __init__(self, *, search_html=SEARCH_HTML, track_html=TRACK_HTML, fail=False):
        self.search_html = search_html
        self.track_html = track_html
        self.fail = fail
        self.calls = []

    def get(self, url, params=None, headers=None, proxies=None, timeout=None):
        self.calls.append({"url": url, "params": params, "proxies": proxies})
        if self.fail:
            raise fma_source.requests.ConnectionError("boom")
        if url == fma_source.SEARCH_URL:
            return FakeResponse(text=self.search_html)
        return FakeResponse(text=self.track_html)


class FMASearchParseTests(unittest.TestCase):
    def test_parse_search_page_reads_real_payload(self):
        songs = fma_source.parse_search_page(SEARCH_HTML, 20)
        self.assertEqual(len(songs), 2)
        first = songs[0]
        self.assertEqual(first["id"], "https://freemusicarchive.org/music/Normal_Love/Survival_Tricks/02_Electrolytes_in_the_Brine/")
        self.assertEqual(first["name"], "Electrolytes in the Brine")
        self.assertEqual(first["artist"], "Normal Love")
        self.assertEqual(first["duration"], 4 * 60 + 49)
        self.assertEqual(first["source"], "fma")
        # 搜索页不解析直链: 取址时才打曲目页。
        self.assertEqual(first["url"], "")
        self.assertFalse(first["is_invalid"])

    def test_parse_search_page_limit(self):
        self.assertEqual(len(fma_source.parse_search_page(SEARCH_HTML, 1)), 1)

    def test_parse_search_page_ignores_garbage(self):
        markup = "<div data-track-info='not json'>" + SEARCH_HTML
        songs = fma_source.parse_search_page(markup, 20)
        self.assertEqual(len(songs), 2)


class FMAResolveTests(unittest.TestCase):
    def test_resolve_reads_file_url_from_track_page(self):
        session = FakeSession()
        target = fma_source.resolve_by_id(
            "https://freemusicarchive.org/music/Normal_Love/Survival_Tricks/02_Electrolytes_in_the_Brine/",
            session=session,
        )
        self.assertTrue(target["url"].startswith("https://files.freemusicarchive.org/"))
        self.assertTrue(target["url"].endswith(".mp3"))
        self.assertEqual(target["ext"], "mp3")
        self.assertEqual(len(session.calls), 1)

    def test_resolve_rejects_foreign_host(self):
        session = FakeSession()
        target = fma_source.resolve_by_id("https://evil.example/music/x/", session=session)
        self.assertEqual(target, {"url": "", "ext": ""})
        self.assertEqual(session.calls, [], "非 FMA 域名不得发起请求(SSRF)")

    def test_resolve_rejects_non_http(self):
        self.assertEqual(fma_source.resolve_by_id("javascript:alert(1)"), {"url": "", "ext": ""})

    def test_resolve_folds_duplicate_slashes(self):
        session = FakeSession()
        fma_source.resolve_by_id(
            "https://freemusicarchive.org/music/love-666//turn-it-up/", session=session
        )
        self.assertEqual(
            session.calls[0]["url"],
            "https://freemusicarchive.org/music/love-666/turn-it-up/",
        )

    def test_resolve_failure_returns_empty_instead_of_raising(self):
        target = fma_source.resolve_by_id(
            "https://freemusicarchive.org/music/x/", session=FakeSession(fail=True)
        )
        self.assertEqual(target, {"url": "", "ext": ""})


class FMAProxyTests(unittest.TestCase):
    def test_proxies_from_env(self):
        with mock.patch.dict(
            "os.environ", {"MELODEX_PROVIDER_FOREIGN_PROXY": "http://192.168.1.99:7890"}
        ):
            self.assertEqual(
                fma_source._proxies(),
                {"http": "http://192.168.1.99:7890", "https": "http://192.168.1.99:7890"},
            )
        with mock.patch.dict("os.environ", {}, clear=True):
            self.assertIsNone(fma_source._proxies())

    def test_search_passes_proxy_to_session(self):
        session = FakeSession()
        with mock.patch.dict(
            "os.environ", {"MELODEX_PROVIDER_FOREIGN_PROXY": "http://proxy:7890"}
        ):
            fma_source.search("love", 3, session=session)
        self.assertEqual(
            session.calls[0]["proxies"], {"http": "http://proxy:7890", "https": "http://proxy:7890"}
        )


class FMABridgeWiringTests(unittest.TestCase):
    def test_app_search_routes_fma_to_native_source(self):
        with mock.patch.object(fma_source, "search", return_value=[{"id": "x"}]) as search:
            result = bridge_app.search({"source": "fma", "keyword": "love", "limit": 5}, work_dir=".")
        search.assert_called_once_with("love", 5, cookie="")
        self.assertEqual(result, {"songs": [{"id": "x"}]})

    def test_app_resolve_routes_fma(self):
        with mock.patch.object(
            fma_source, "resolve_by_id", return_value={"url": "https://files.freemusicarchive.org/a.mp3", "ext": "mp3"}
        ) as resolve:
            result = bridge_app.resolve({"source": "fma", "id": "https://freemusicarchive.org/music/a/"})
        resolve.assert_called_once_with("https://freemusicarchive.org/music/a/", cookie="")
        self.assertEqual(result["url"], "https://files.freemusicarchive.org/a.mp3")


if __name__ == "__main__":
    unittest.main()
