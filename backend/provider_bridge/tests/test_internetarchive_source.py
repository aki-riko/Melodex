"""Internet Archive 原生搜索/取址的测试。

样本来自 2026-12-11 对真实 archive.org 的抓取:
  advancedsearch.php -> {"response":{"docs":[{"identifier","title","creator"}]}}
  metadata/<identifier> -> {"files":[{"name","format","size","length"},...]}
  download/<identifier>/<name> 是确定性直链。

metadata 里同一首歌通常同时有 original(MP3/FLAC)、derivative(OGG)、
Columbia Peaks(.afpk) 与封面图, 必须只保留最高音质的那一份。
"""

import unittest
from unittest import mock

from provider_bridge import app as bridge_app
from provider_bridge import internetarchive_source as ia


SEARCH_PAYLOAD = {
    "response": {
        "numFound": 386,
        "docs": [
            {
                "creator": "Bobo Lo",
                "identifier": "DjMagKollektivArtists.InRussiaInLoveX",
                "title": "DJ Mag Kollektiv Artists. In Russia, In Love x",
            },
            {"identifier": "20k113", "title": "i love the simpsons ep", "creator": "mc iedh"},
        ],
    }
}

# 逐字取自真实 metadata 响应(截掉了与音频无关的字段)。
METADATA_PAYLOAD = {
    "metadata": {"title": "i love the simpsons ep", "creator": "mc iedh"},
    "files": [
        {
            "name": "20k113-mc-iedh-01-grampa-simpson-sez.MP3",
            "source": "original",
            "format": "VBR MP3",
            "size": "180638",
            "length": "289.32",
            "title": "grampa simpson sez",
        },
        {
            "name": "20k113-mc-iedh-01-grampa-simpson-sez.afpk",
            "source": "derivative",
            "format": "Columbia Peaks",
            "size": "15000",
        },
        {
            "name": "20k113-mc-iedh-01-grampa-simpson-sez.ogg",
            "source": "derivative",
            "format": "Ogg Vorbis",
            "size": "300178",
            "length": "72.52",
        },
        {
            "name": "20k113-mc-iedh-01-grampa-simpson-sez.png",
            "source": "derivative",
            "format": "PNG",
            "size": "9000",
        },
        {
            "name": "20k113-mc-iedh-01-grampa-simpson-sez_sample.mp3",
            "source": "derivative",
            "format": "VBR MP3",
            "size": "5000",
            "length": "8",
        },
    ],
}


class FakeResponse:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self):
        if self.status_code >= 400:
            raise ia.requests.HTTPError(f"HTTP {self.status_code}")

    def json(self):
        return self._payload


class FakeSession:
    def __init__(self, *, fail=False):
        self.fail = fail
        self.calls = []

    def get(self, url, params=None, headers=None, proxies=None, timeout=None):
        self.calls.append({"url": url, "params": params, "proxies": proxies})
        if self.fail:
            raise ia.requests.ConnectionError("boom")
        if url == ia.SEARCH_URL:
            return FakeResponse(SEARCH_PAYLOAD)
        return FakeResponse(METADATA_PAYLOAD)


class NormalizeFilesTests(unittest.TestCase):
    def test_normalize_files_keeps_best_format_per_stem(self):
        files = ia.normalize_files(METADATA_PAYLOAD["files"])
        self.assertEqual(len(files), 1)
        item = files[0]
        self.assertEqual(item["name"], "20k113-mc-iedh-01-grampa-simpson-sez.MP3")
        self.assertEqual(item["ext"], "mp3")
        self.assertEqual(item["size"], 180638)
        self.assertEqual(item["duration"], 289)
        # 180638*8/289.32/1000 ≈ 4.99kbps —— 真实 VBR MP3, 不按格式硬猜 320。
        self.assertLess(item["bitrate"], 10)

    def test_normalize_files_prefers_flac(self):
        files = ia.normalize_files(
            [
                {"name": "x.mp3", "format": "VBR MP3", "size": "100", "length": "10"},
                {"name": "x.flac", "format": "Flac", "size": "300", "length": "10"},
            ]
        )
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0]["ext"], "flac")

    def test_normalize_files_skips_spectrogram_and_samples(self):
        files = ia.normalize_files(
            [
                {"name": "x_spectrogram.png", "format": "PNG"},
                {"name": "x_sample.mp3", "format": "VBR MP3", "length": "8"},
                {"name": "x.mp3", "format": "VBR MP3", "length": "200"},
            ]
        )
        self.assertEqual([item["name"] for item in files], ["x.mp3"])

    def test_normalize_files_skips_oversized_recordings(self):
        # 整场演唱会可能几百 MB; Melodex 下载整段读进内存, 不能让它进候选。
        files = ia.normalize_files(
            [
                {"name": "huge.mp3", "format": "VBR MP3", "size": str(400 * 1024 * 1024), "length": "11000"},
                {"name": "ok.mp3", "format": "VBR MP3", "size": "1000000", "length": "200"},
            ]
        )
        self.assertEqual([item["name"] for item in files], ["ok.mp3"])


class BuildTracksTests(unittest.TestCase):
    def test_build_tracks_exposes_direct_download_url(self):
        files = ia.normalize_files(METADATA_PAYLOAD["files"])
        songs = ia._build_tracks("20k113", "i love the simpsons ep", "mc iedh", files, 20)
        self.assertEqual(len(songs), 1)
        song = songs[0]
        self.assertEqual(song["id"], "20k113/20k113-mc-iedh-01-grampa-simpson-sez.MP3")
        self.assertTrue(song["url"].startswith("https://archive.org/download/20k113/"))
        self.assertEqual(song["cover"], "https://archive.org/services/img/20k113")
        self.assertEqual(song["source"], "internetarchive")
        self.assertFalse(song["is_invalid"])
        self.assertNotIn("has_lossless", song["extra"])

    def test_build_tracks_marks_flac_lossless(self):
        files = ia.normalize_files(
            [{"name": "x.flac", "format": "Flac", "size": "300", "length": "10"}]
        )
        song = ia._build_tracks("id", "t", "c", files, 20)[0]
        self.assertEqual(song["extra"]["has_lossless"], "1")
        self.assertEqual(song["ext"], "flac")


class ResolveTests(unittest.TestCase):
    def test_resolve_builds_deterministic_url_and_quotes(self):
        target = ia.resolve_by_id("20k113/my file (live).MP3")
        self.assertEqual(
            target["url"],
            "https://archive.org/download/20k113/my%20file%20%28live%29.MP3",
        )
        self.assertEqual(target["ext"], "mp3")

    def test_resolve_rejects_path_traversal(self):
        self.assertEqual(ia.resolve_by_id("../etc/passwd"), {"url": "", "ext": ""})
        self.assertEqual(ia.resolve_by_id("id/../../x"), {"url": "", "ext": ""})
        self.assertEqual(ia.resolve_by_id("id\\x"), {"url": "", "ext": ""})

    def test_resolve_rejects_missing_parts(self):
        self.assertEqual(ia.resolve_by_id(""), {"url": "", "ext": ""})
        self.assertEqual(ia.resolve_by_id("onlyidentifier"), {"url": "", "ext": ""})


class SearchTests(unittest.TestCase):
    def setUp(self):
        # metadata 有模块级 TTL 缓存: 其他用例先跑会污染"是否发了请求"的断言。
        ia._cache.clear()

    def test_search_expands_metadata_into_tracks(self):
        session = FakeSession()
        songs = ia.search("love", 10, session=session)
        self.assertGreaterEqual(len(songs), 1)
        # 两个条目各拉一次 metadata。
        metadata_calls = [call for call in session.calls if "metadata/" in call["url"]]
        self.assertEqual(len(metadata_calls), 2)
        self.assertTrue(all(song["source"] == "internetarchive" for song in songs))

    def test_search_failure_raises_for_upper_layer(self):
        with self.assertRaises(ia.requests.RequestException):
            ia.search("love", 10, session=FakeSession(fail=True))


class ProxyTests(unittest.TestCase):
    def setUp(self):
        ia._cache.clear()

    def test_proxies_from_env(self):
        with mock.patch.dict(
            "os.environ", {"MELODEX_PROVIDER_FOREIGN_PROXY": "http://192.168.1.99:7890"}
        ):
            self.assertEqual(
                ia._proxies(),
                {"http": "http://192.168.1.99:7890", "https": "http://192.168.1.99:7890"},
            )
        with mock.patch.dict("os.environ", {}, clear=True):
            self.assertIsNone(ia._proxies())

    def test_search_and_metadata_pass_proxy(self):
        session = FakeSession()
        with mock.patch.dict(
            "os.environ", {"MELODEX_PROVIDER_FOREIGN_PROXY": "http://proxy:7890"}
        ):
            ia.search("love", 10, session=session)
        proxy = {"http": "http://proxy:7890", "https": "http://proxy:7890"}
        self.assertTrue(all(call["proxies"] == proxy for call in session.calls))


class BridgeWiringTests(unittest.TestCase):
    def test_app_search_routes_internetarchive_to_native_source(self):
        with mock.patch.object(ia, "search", return_value=[{"id": "x"}]) as search:
            result = bridge_app.search(
                {"source": "internetarchive", "keyword": "love", "limit": 5}, work_dir="."
            )
        search.assert_called_once_with("love", 5, cookie="")
        self.assertEqual(result, {"songs": [{"id": "x"}]})

    def test_app_resolve_routes_internetarchive(self):
        with mock.patch.object(
            ia, "resolve_by_id", return_value={"url": "https://archive.org/download/a/b.mp3", "ext": "mp3"}
        ) as resolve:
            result = bridge_app.resolve({"source": "internetarchive", "id": "a/b.mp3"})
        resolve.assert_called_once_with("a/b.mp3", cookie="")
        self.assertEqual(result["url"], "https://archive.org/download/a/b.mp3")


if __name__ == "__main__":
    unittest.main()
