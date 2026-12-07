import json
import unittest
from types import SimpleNamespace
from unittest import mock

from provider_bridge import qr as qr_module
from provider_bridge.collections import collection
from provider_bridge.platforms.netease import NeteaseCollections
from provider_bridge.qr import check as qr_check
from provider_bridge.qr import create as qr_create


def patch_eapi_params():
    """打桩 eapi 加密: 单测环境不装快照的 AES 依赖, 生产镜像里才有。

    与 test_netease_source.py 的 patch_eapi_params 同一约定 —— 只替换加密这一步,
    请求路径/表单形状/Cookie 处理仍然真实执行, 这样测试才锁得住"换成 eapi 后还在用
    /eapi/ 路径和 params= 表单"。
    """
    return mock.patch.object(
        qr_module, "_eapi_params", side_effect=lambda path_api, payload: f"stub:{path_api}"
    )


class FakeResponse:
    def __init__(self, payload, cookies=()):
        self.content = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.cookies = [SimpleNamespace(name=name, value=value) for name, value in cookies]

    def raise_for_status(self):
        return None


class FakeSession:
    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        for prefix, payload in self.routes:
            if url.startswith(prefix):
                return FakeResponse(payload)
        raise AssertionError(f"unexpected request {method} {url}")

    def post(self, url, **kwargs):
        self.calls.append(("POST", url, kwargs))
        for prefix, payload in self.routes:
            if url.startswith(prefix):
                if isinstance(payload, tuple):
                    return FakeResponse(payload[0], payload[1])
                return FakeResponse(payload)
        raise AssertionError(f"unexpected request POST {url}")


class CollectionSidecarTests(unittest.TestCase):
    def test_netease_search_maps_collection(self):
        session = FakeSession([
            ("https://music.163.com/api/search/get/web", {
                "result": {"playlists": [{"id": 7, "name": "歌单", "coverImgUrl": "https://cover", "trackCount": 2}]}
            })
        ])
        result = NeteaseCollections("MUSIC_U=test", session).search_playlist("晴天")
        self.assertEqual(result[0]["id"], "7")
        self.assertEqual(result[0]["track_count"], 2)
        cookie_header = session.calls[0][2]["headers"]["Cookie"]
        self.assertIn("MUSIC_U=test", cookie_header)
        self.assertIn("deviceId=pyncm!", cookie_header, "web API 必须带设备 cookie(风控要求)")

    def test_collection_dispatches_detail(self):
        session = FakeSession([
            ("https://music.163.com/api/v6/playlist/detail", {
                "playlist": {"id": 7, "name": "歌单", "trackCount": 1},
            })
        ])
        result = collection({"source": "netease", "action": "playlist", "id": "7"}, session=session)
        self.assertEqual(result["collection"]["id"], "7")
        self.assertEqual(result["songs"], [])

    def test_qr_check_maps_state_and_cookie(self):
        session = FakeSession([
            ("https://interface3.music.163.com/eapi/login/qrcode/client/login",
             ({"code": 803}, (("MUSIC_U", "cookie"),)))
        ])
        with patch_eapi_params():
            result = qr_check({"source": "netease", "key": "key-1"}, session=session)
        self.assertEqual(result["result"]["status"], "success")
        self.assertEqual(result["result"]["cookie"], "MUSIC_U=cookie")

    def test_qr_create_encodes_key_in_verification_url(self):
        session = FakeSession([
            ("https://interface3.music.163.com/eapi/login/qrcode/unikey", {"unikey": "key/a?b"})
        ])
        with patch_eapi_params():
            result = qr_create({"source": "netease"}, session=session)
        self.assertEqual(result["challenge"]["url"], "https://music.163.com/login?codekey=key%2Fa%3Fb")

    def test_qr_uses_eapi_path_and_device_fingerprint(self):
        """协议层回归: 必须是 eapi 加密通道 + 设备指纹, 不能退回明文网页版。

        2026-11-23 真实事故: 扫码后返回 8821「请切换其他登录方式或升级新版本再试」,
        那是**网页版明文通道**的风控。改成 eapi(客户端协议)后必须:
          * 请求打在 interface3 域名的 /eapi/ 路径;
          * 参数走 params=(加密), 不再是明文字段;
          * 带设备 cookie(os/appver/deviceId), 缺了会被当成非客户端。
        """
        session = FakeSession([
            ("https://interface3.music.163.com/eapi/login/qrcode/unikey", {"unikey": "k1"})
        ])
        with patch_eapi_params():
            qr_create({"source": "netease"}, session=session)

        method, url, kwargs = session.calls[0]
        self.assertEqual(method, "POST")
        self.assertIn("/eapi/login/qrcode/unikey", url, "必须走 eapi 加密通道")
        self.assertNotIn("/api/login/qrcode/unikey", url, "不能退回明文网页版路径")
        self.assertIn("params", kwargs.get("data") or {}, "参数必须加密放进 params")
        self.assertNotIn("type", kwargs.get("data") or {}, "不能发送明文 type 字段")
        cookies = kwargs.get("cookies") or {}
        self.assertEqual(cookies.get("deviceId"), "pyncm!", "必须带设备指纹")

    def test_qr_risk_code_is_reported_with_guidance(self):
        """8821 风控码必须与"普通失败"区分开, 并给出可执行建议。

        旧实现把它归成 failed, 前端只能显示"登录失败，请重试" —— 用户照着重试
        依然失败, 因为这是风控而不是偶发错误。
        """
        session = FakeSession([
            ("https://interface3.music.163.com/eapi/login/qrcode/client/login",
             {"code": 8821, "message": "请切换其他登录方式或升级新版本再试"})
        ])
        with patch_eapi_params():
            result = qr_check({"source": "netease", "key": "k2"}, session=session)["result"]
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["extra"]["risk_code"], "8821")
        # 提示必须包含"怎么办", 不能只有上游原文
        self.assertIn("手填 Cookie", result["message"])
        self.assertIn("8821", result["message"])

    def test_qr_waiting_state_does_not_carry_cookie(self):
        """801 等待扫码不能带 cookie, 否则会被误判成登录成功并持久化空凭据。"""
        session = FakeSession([
            ("https://interface3.music.163.com/eapi/login/qrcode/client/login", {"code": 801})
        ])
        with patch_eapi_params():
            result = qr_check({"source": "netease", "key": "k3"}, session=session)["result"]
        self.assertEqual(result["status"], "waiting")
        self.assertNotIn("cookie", result)

    def test_unknown_collection_source_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "unsupported collection source"):
            collection({"source": "unknown", "action": "categories"})

    def test_migu_user_playlists_is_a_provider_error(self):
        with self.assertRaisesRegex(ValueError, "not supported"):
            collection({"source": "migu", "action": "user_playlists"})

    # ── QQ 歌单/专辑不得谎报 has_lossless ──────────────────────────────────────
    #
    # 真机事故(2026-11-25, NAS 生产日志, 已逐条取证):
    #   付费单曲「深蓝泡沫 - Hotcell」(qq mid=0008mqT01SeqJC, is_paid=1)从歌单进入,
    #   QQ 歌单接口返回 sizeflac > 0(平台上确实存在 FLAC 版本), 于是被打上
    #   has_lossless=1。但这条曲付费, 实际取址只能拿到 640k OGG。
    #   后果链:
    #     ① stream_quality.go 认为「副本有损、在线无损」→ 放弃本地副本回源;
    #     ② 上游给的仍是**同一个**文件(17,095,734 字节, 与副本一字节不差);
    #     ③ 每次播放白传 16.3 MB, 音质分毫未涨。日志原文:
    #        [stream] 副本为有损(ogg),在线源声明无损,改走在线 rel="深蓝泡沫 - Hotcell.ogg"
    #        [stream-range] resolved ... total=17095734 ext="ogg"
    #
    # has_lossless 的**契约**是「已解析出真实下载地址, 且其扩展名是无损格式」——
    # 歌单/专辑接口根本不解析下载地址(url 恒为空), 此刻对格式一无所知, 无权断言。
    # 该键同时被 stream_quality.go 与前端 playerAutoDownload.js 当硬证据消费, 一旦
    # 谎报就同时污染「要不要回源」与「要不要重下」两个决策。
    #
    # 下方两条为此断言: 有 sizeflac 也只能写 lossless_available(纯展示),
    # **绝不能**写 has_lossless。

    def test_qq_collection_songs_do_not_claim_has_lossless_from_sizeflac(self):
        """QQ 歌单返回 sizeflac>0 时, 不得写 has_lossless(必须写 lossless_available)。"""
        session = FakeSession([
            ("https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg", {
                "cdlist": [{
                    "dissid": "123", "dissname": "歌单",
                    "songlist": [{
                        "songmid": "0008mqT01SeqJC", "songname": "深蓝泡沫",
                        "albummid": "004BYFnE3KDCpq", "albumname": "深蓝泡沫",
                        "interval": 219, "sizeflac": 45712849,
                        "singer": [{"name": "Hotcell"}],
                        "pay": {"paytrackprice": 200},
                    }],
                }],
            })
        ])
        result = collection(
            {"source": "qq", "action": "playlist", "id": "123", "cookie": "qm_keyst=x"},
            session=session,
        )
        songs = result["songs"]
        self.assertEqual(len(songs), 1)
        extra = songs[0]["extra"]
        # 核心断言: 没解析过下载地址, 就不许声称能拿到无损。
        self.assertNotIn(
            "has_lossless", extra,
            "歌单路径未解析下载地址, 写 has_lossless 会让 stream_quality.go 误判"
            "「在线无损」而放弃本地副本, 白白重复下载同一个有损文件",
        )
        # 但「平台上有无损版本」这个事实仍保留, 只是换个不承载取址结论的键。
        self.assertEqual(extra["lossless_available"], "1")
        # 付费标记与原行为保持一致。
        self.assertEqual(extra["is_paid"], "1")

    def test_qq_collection_songs_without_sizeflac_have_no_lossless_flag(self):
        """无 sizeflac 时不写任何无损相关键(与有 sizeflac 时形成对照)。"""
        session = FakeSession([
            ("https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg", {
                "data": {
                    "albummid": "004BYFnE3KDCpq", "albumname": "深蓝泡沫",
                    "list": [{
                        "songmid": "0008mqT01SeqJC", "songname": "深蓝泡沫",
                        "interval": 219,
                        "singer": [{"name": "Hotcell"}],
                    }],
                },
            })
        ])
        result = collection(
            {"source": "qq", "action": "album", "id": "004BYFnE3KDCpq", "cookie": "qm_keyst=x"},
            session=session,
        )
        extra = result["songs"][0]["extra"]
        self.assertNotIn("has_lossless", extra)
        self.assertNotIn("lossless_available", extra)


class UserPlaylistsByUserIDTests(unittest.TestCase):
    """查看**指定用户**公开歌单(2026-12 新增)。

    真实探测结论:
      · 网易 /api/user/playlist?uid=639943 不带 MUSIC_U(只带设备 cookie)
        返回 code=200 + 11 张歌单;不存在的 uid 返回 200 + 空列表。
      · QQ fcg_user_created_diss?hostuin=3413833718 匿名可用;
        对方隐藏歌单时上游回 code=4000 "check privacy error!"。
      · ★ QQ 该接口的字段名与搜索/分类接口不同(diss_name/diss_cover/song_cnt/
        listen_num/tid),过去只认 dissname/imgurl/song_count/listennum,
        所以「我的 QQ 歌单」一直是空的 —— 下面逐字段锁死新口径。
    """

    def test_netease_user_playlists_uses_given_uid_without_login(self):
        session = FakeSession([
            ("https://music.163.com/api/user/playlist", {
                "code": 200,
                "playlist": [{
                    "id": 762336, "name": "TA喜欢的音乐", "trackCount": 107,
                    "creator": {"nickname": "某人"},
                }],
            }),
        ])
        result = collection(
            {"source": "netease", "action": "user_playlists", "user_id": "639943"},
            session=session,
        )
        playlists = result["collections"]
        self.assertEqual([item["id"] for item in playlists], ["762336"])
        self.assertEqual(playlists[0]["track_count"], 107)
        self.assertEqual(playlists[0]["creator"], "某人")
        urls = [call[1] for call in session.calls]
        self.assertTrue(all("api/nuser/account/get" not in url for url in urls),
                        "指定 uid 时不得再查当前登录账号(匿名即可看他人公开歌单)")
        self.assertIn("uid=639943", urls[0])

    def test_qq_user_playlists_uses_given_uin_and_maps_real_field_names(self):
        session = FakeSession([
            ("https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss", {
                "code": 0, "subcode": 0, "message": "ok",
                "data": {
                    "hostname": "腾讯音乐人",
                    "disslist": [
                        # tid=0 是「QZone背景音乐」目录项,不是真歌单。
                        {"diss_name": "QZone背景音乐", "tid": 0, "dirid": 205, "song_cnt": 14},
                        {
                            "diss_name": "浅眠序曲", "diss_cover": "https://cover/1.jpg",
                            "song_cnt": 22, "listen_num": 12141, "tid": 9795841986,
                        },
                    ],
                },
            }),
        ])
        result = collection(
            {"source": "qq", "action": "user_playlists", "user_id": "3413833718"},
            session=session,
        )
        playlists = result["collections"]
        self.assertEqual([item["id"] for item in playlists], ["9795841986"])
        self.assertEqual(playlists[0]["name"], "浅眠序曲")
        self.assertEqual(playlists[0]["cover"], "https://cover/1.jpg")
        self.assertEqual(playlists[0]["track_count"], 22)
        self.assertEqual(playlists[0]["play_count"], 12141)
        self.assertEqual(playlists[0]["creator"], "腾讯音乐人")
        self.assertIn("hostuin=3413833718", session.calls[0][1])

    def test_qq_user_playlists_privacy_error_is_reported(self):
        session = FakeSession([
            ("https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss", {
                "code": 4000, "subcode": 0, "message": "check privacy error!",
            }),
        ])
        with self.assertRaisesRegex(ValueError, "未公开歌单"):
            collection(
                {"source": "qq", "action": "user_playlists", "user_id": "3509852917"},
                session=session,
            )


class UserSearchTests(unittest.TestCase):
    """按昵称搜索用户(2026-12 新增)。

    真实事故: 用户在家导入弹窗填了昵称「伤心的律师」, 而接口只收数字 uid,
    后端 400 且前端把列表清空 —— 用户既没导成, 也没法纠正输入。
    网易 web 搜索 type=1002 实测能按昵称精确命中(userId=470170473)。
    QQ 音乐没有公开用户搜索(musicu body.user.list 恒为空)。
    """

    def test_netease_search_user_maps_candidates(self):
        session = FakeSession([
            ("https://music.163.com/api/search/get/web", {
                "code": 200,
                "result": {"userprofiles": [{
                    "userId": 470170473, "nickname": "伤心的律师",
                    "avatarUrl": "http://p4.music.126.net/avatar.jpg",
                    "playlistCount": 25,
                }]},
            }),
        ])
        result = collection(
            {"source": "netease", "action": "search_user", "keyword": "伤心的律师"},
            session=session,
        )
        users = result["users"]
        self.assertEqual(len(users), 1)
        self.assertEqual(users[0]["user_id"], "470170473")
        self.assertEqual(users[0]["nickname"], "伤心的律师")
        self.assertEqual(users[0]["playlist_count"], 25)
        self.assertEqual(users[0]["avatar"], "http://p4.music.126.net/avatar.jpg")
        # 搜索用户与搜索歌单共用同一个 web 搜索接口, 但 type 必须是 1002。
        self.assertEqual(session.calls[0][2]["data"].get("type"), 1002)

    def test_qq_search_user_is_rejected_with_guidance(self):
        with self.assertRaisesRegex(ValueError, "不支持按昵称搜索"):
            collection(
                {"source": "qq", "action": "search_user", "keyword": "伤心的律师"},
                session=FakeSession([]),
            )


class NeteaseCollectionDetailTests(unittest.TestCase):
    """网易专辑/歌单详情的真实响应形状(2026-12 实测)。

    两条都是会让用户看到"空歌单/专辑缺歌"的真实缺陷:
      · 专辑歌曲在 `album.songs`, 顶层 `songs` 恒为空(实测 /api/album/2866725:
        顶层 0 首, album.songs 14 首) —— 读顶层会让专辑详情永远为空;
      · /api/v6/playlist/detail 只回前 10 首(trackCount=40, tracks=10, trackIds=40),
        其余要按 trackIds 打 /api/song/detail 补齐 —— 只读 tracks 会让歌单缺 3/4。
    """

    def test_album_reads_songs_from_album_payload(self):
        session = FakeSession([
            ("https://music.163.com/api/album/2866725", {
                "code": 200,
                "album": {
                    "id": 2866725, "name": "When I Drifted I Heard a Faint Melody", "size": 2,
                    "songs": [
                        {
                            "id": 28748583, "name": "As I Awoke", "duration": 97485,
                            "artists": [{"name": "Aural Method"}],
                            "album": {"id": 2866725, "name": "When I Drifted I Heard a Faint Melody",
                                      "picUrl": "https://p1.music.126.net/cover.jpg"},
                        },
                        {
                            "id": 28748584, "name": "Second Track", "duration": 60000,
                            "artists": [{"name": "Aural Method"}],
                            "album": {"id": 2866725, "name": "When I Drifted I Heard a Faint Melody"},
                        },
                    ],
                },
            })
        ])
        result = collection({"source": "netease", "action": "album", "id": "2866725"}, session=session)
        self.assertEqual([song["id"] for song in result["songs"]], ["28748583", "28748584"])
        self.assertEqual(result["songs"][0]["duration"], 97)
        self.assertEqual(result["songs"][0]["artist"], "Aural Method")
        self.assertEqual(result["songs"][0]["cover"], "https://p1.music.126.net/cover.jpg")

    def test_playlist_fills_missing_tracks_from_track_ids(self):
        session = FakeSession([
            ("https://music.163.com/api/v6/playlist/detail", {
                "code": 200,
                "playlist": {
                    "id": 7, "name": "歌单", "trackCount": 3,
                    "tracks": [{
                        "id": 11, "name": "第一首", "dt": 100000,
                        "ar": [{"name": "甲"}], "al": {"id": 1, "name": "专辑一"},
                    }],
                    "trackIds": [{"id": 11}, {"id": 22}, {"id": 33}],
                },
            }),
            ("https://music.163.com/api/song/detail", {
                "code": 200,
                "songs": [
                    {
                        "id": 22, "name": "第二首", "duration": 200000,
                        "artists": [{"name": "乙"}],
                        "album": {"id": 2, "name": "专辑二", "picUrl": "https://cover/2.jpg"},
                    },
                    {
                        "id": 33, "name": "第三首", "duration": 300000,
                        "artists": [{"name": "丙"}],
                        "album": {"id": 3, "name": "专辑三"},
                    },
                ],
            }),
        ])
        result = collection({"source": "netease", "action": "playlist", "id": "7"}, session=session)
        self.assertEqual([song["id"] for song in result["songs"]], ["11", "22", "33"])
        self.assertEqual(result["songs"][1]["name"], "第二首")
        self.assertEqual(result["songs"][2]["artist"], "丙")
        detail_calls = [call for call in session.calls if "song/detail" in call[1]]
        self.assertEqual(len(detail_calls), 1, "缺失曲目必须批量补一次, 不能逐首请求")
        self.assertIn("[22, 33]", detail_calls[0][1])

    def test_playlist_skips_detail_request_when_tracks_complete(self):
        session = FakeSession([
            ("https://music.163.com/api/v6/playlist/detail", {
                "code": 200,
                "playlist": {
                    "id": 8, "name": "完整歌单", "trackCount": 1,
                    "tracks": [{"id": 11, "name": "唯一一首", "dt": 1000}],
                    "trackIds": [{"id": 11}],
                },
            }),
        ])
        result = collection({"source": "netease", "action": "playlist", "id": "8"}, session=session)
        self.assertEqual([song["id"] for song in result["songs"]], ["11"])
        self.assertEqual([call for call in session.calls if "song/detail" in call[1]], [])


class SequencedSession(FakeSession):
    """按顺序返回响应, 用于验证"被风控 -> 重试成功"的路径。"""

    def __init__(self, payloads):
        super().__init__([])
        self.payloads = list(payloads)

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        payload = self.payloads.pop(0) if len(self.payloads) > 1 else self.payloads[0]
        return FakeResponse(payload)


class NeteaseRiskControlTests(unittest.TestCase):
    """网易 web API 的设备 cookie 与 -462 重试。

    2026-12 真机坐实(NAS 生产出口): 同一 URL 不带设备 cookie 连续 6 次全回
    code=-462「绑定手机后，可进行下一步操作哦~」; 带上
    `os=pc; appver=; osver=; deviceId=pyncm!` 后 6/6 正常。用户看到的现象就是
    「网易云专辑/歌单是空的」。
    """

    BLOCKED = {"code": -462, "message": "绑定手机后，可进行下一步操作哦~"}

    def _album_payload(self):
        return {
            "code": 200,
            "album": {
                "id": 2866725, "name": "When I Drifted", "size": 1,
                "songs": [{
                    "id": 28748583, "name": "As I Awoke", "duration": 97485,
                    "artists": [{"name": "Aural Method"}],
                    "album": {"id": 2866725, "name": "When I Drifted"},
                }],
            },
        }

    def test_album_request_carries_device_cookie(self):
        session = FakeSession([("https://music.163.com/api/album/2866725", self._album_payload())])
        result = collection({"source": "netease", "action": "album", "id": "2866725"}, session=session)
        self.assertEqual(len(result["songs"]), 1)
        cookie_header = session.calls[0][2]["headers"]["Cookie"]
        self.assertIn("deviceId=pyncm!", cookie_header)
        self.assertIn("os=pc", cookie_header)

    def test_album_retries_after_risk_control_block(self):
        session = SequencedSession([self.BLOCKED, self._album_payload()])
        with mock.patch("provider_bridge.platforms.netease.time.sleep", return_value=None):
            result = collection({"source": "netease", "action": "album", "id": "2866725"}, session=session)
        self.assertEqual(len(result["songs"]), 1)
        self.assertEqual(
            len([call for call in session.calls if "api/album" in call[1]]), 2,
            "风控响应必须触发一次重试, 而不是直接把空专辑返回给用户",
        )

    def test_album_reports_upstream_code_when_all_attempts_blocked(self):
        session = SequencedSession([self.BLOCKED])
        with mock.patch("provider_bridge.platforms.netease.time.sleep", return_value=None):
            with self.assertRaisesRegex(ValueError, "-462"):
                collection({"source": "netease", "action": "album", "id": "2866725"}, session=session)

    def test_playlist_retries_after_risk_control_block(self):
        ok = {
            "code": 200,
            "playlist": {
                "id": 7, "name": "歌单", "trackCount": 1,
                "tracks": [{"id": 11, "name": "第一首", "dt": 1000}],
                "trackIds": [{"id": 11}],
            },
        }
        session = SequencedSession([self.BLOCKED, ok])
        with mock.patch("provider_bridge.platforms.netease.time.sleep", return_value=None):
            result = collection({"source": "netease", "action": "playlist", "id": "7"}, session=session)
        self.assertEqual([song["id"] for song in result["songs"]], ["11"])


if __name__ == "__main__":
    unittest.main()
