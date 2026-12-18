"""Bilibili 扫码登录实现的测试。

响应形状全部取自对真实接口的实测(2026-12-17, 匿名):
    passport.bilibili.com/x/passport-login/web/qrcode/generate
        -> {"code":0,"data":{"qrcode_key":"<32位>","url":"https://account.bilibili.com/h5/account-h5/auth/scan-web?...qrcode_key=<32位>&..."}}
    .../qrcode/poll?qrcode_key=<32位>
        -> {"code":0,"data":{"code":86101,"message":"未扫码","url":"","refresh_token":"","timestamp":0}}

关键现实约束(本实现的全部存在理由):
  - **bilibili 不给二维码图片**: generate 只回 url; `/x/passport-login/web/qrcode/png`
    实测 404, 扫码页是 SPA 空壳(HTML 里 qrcode/QRCode/canvas 计数全为 0)。
    所以只回 url, 由前端 QRCodeCanvas 绘制 —— 前端不需要改。
  - **内层状态码与网易/QQ 三套互不通用**(bilibili 86101 vs 网易 801 vs QQ 66)。
  - **凭据在 Set-Cookie 响应头**, 只读 body 会得到"成功但没凭据"。
"""

import json
import unittest
from unittest import mock

from provider_bridge import bilibili_login
from provider_bridge import qr as qr_module


class _FakeResponse:
    def __init__(self, payload, cookies=None):
        self._payload = payload
        self.cookies = cookies or {}

    def raise_for_status(self):
        return None

    @property
    def content(self):
        return json.dumps(self._payload).encode("utf-8")


class _FakeSession:
    def __init__(self, routes):
        self.routes = routes
        self.urls = []

    def get(self, url, **kwargs):
        self.urls.append(url)
        for prefix, target in self.routes.items():
            if url.startswith(prefix):
                return _FakeResponse(*(target() if callable(target) else (target, {})))
        raise AssertionError(f"unexpected url: {url}")


GENERATE_OK = {"code": 0, "message": "OK", "data": {
    "qrcode_key": "d371e3a77d7d5dbeb534c55c0f2a3a1f",
    "url": "https://account.bilibili.com/h5/account-h5/auth/scan-web?navhide=1&callback=close&qrcode_key=d371e3a77d7d5dbeb534c55c0f2a3a1f&from=",
}}

POLL_WAITING = {"code": 0, "message": "OK", "data": {
    "code": 86101, "message": "未扫码", "url": "", "refresh_token": "", "timestamp": 0,
}}

CREDENTIALS = {"SESSDATA": "sess-value", "bili_jct": "jct-value", "DedeUserID": "1439"}


class BilibiliQRCreateTests(unittest.TestCase):
    def test_create_returns_key_and_scan_url(self):
        session = _FakeSession({bilibili_login.GENERATE_URL: GENERATE_OK})
        challenge = bilibili_login.create(session=session)["challenge"]
        self.assertEqual(challenge["source"], "bilibili")
        self.assertEqual(challenge["key"], "d371e3a77d7d5dbeb534c55c0f2a3a1f")
        # ★ 只有 url, 没有 image_url —— bilibili 不给图片(实测 /png 回 404),
        #   前端靠 QRCodeCanvas 画它。这条是"前端不需要改"的前提。
        self.assertTrue(challenge["url"].startswith("https://account.bilibili.com/"))
        self.assertIn("qrcode_key=", challenge["url"])

    def test_create_rebuilds_url_when_upstream_omits_it(self):
        session = _FakeSession({bilibili_login.GENERATE_URL: {
            "code": 0, "data": {"qrcode_key": "abc123"},
        }})
        challenge = bilibili_login.create(session=session)["challenge"]
        self.assertIn("qrcode_key=abc123", challenge["url"])

    def test_create_raises_on_nonzero_code(self):
        """明确抛错而不是静默返回空 —— 空 challenge 会让前端显示一个永远扫不出的码。"""
        session = _FakeSession({bilibili_login.GENERATE_URL: {
            "code": -509, "message": "请求过于频繁", "data": {},
        }})
        with self.assertRaises(ValueError) as ctx:
            bilibili_login.create(session=session)
        self.assertIn("-509", str(ctx.exception))

    def test_create_raises_when_key_missing(self):
        session = _FakeSession({bilibili_login.GENERATE_URL: {
            "code": 0, "data": {"url": "https://x"},
        }})
        with self.assertRaises(ValueError):
            bilibili_login.create(session=session)


class BilibiliQRCheckTests(unittest.TestCase):
    def test_waiting_state_maps_to_waiting(self):
        """实测状态: 内层 86101「未扫码」。"""
        session = _FakeSession({bilibili_login.POLL_URL: POLL_WAITING})
        result = bilibili_login.check("k", session=session)["result"]
        self.assertEqual(result["status"], "waiting")
        self.assertEqual(result["message"], "未扫码")
        self.assertEqual(result["cookies"], {})
        self.assertNotIn("cookie", result)

    def test_success_collects_credentials_from_response_headers(self):
        """★ 凭据在 Set-Cookie 里, 不在 body —— 只读 body 会"成功但没凭据"。"""
        response = _FakeResponse(
            {"code": 0, "data": {"code": 0, "message": "", "url": "https://www.bilibili.com/" }},
            cookies=dict(CREDENTIALS),
        )

        class _Session:
            def get(self, url, **kwargs):
                return response

        result = bilibili_login.check("k", session=_Session())["result"]
        self.assertEqual(result["status"], "success")
        self.assertEqual(result["cookies"]["SESSDATA"], "sess-value")
        self.assertIn("SESSDATA=sess-value", result["cookie"])
        self.assertEqual(result["extra"]["credential_source"], "bilibili_passport_qr")

    def test_code_zero_without_credentials_is_not_success(self):
        """★ 判据必须是 code=0 **且** 真收到凭据。

        只看 code=0 会把"扫码成功但凭据没收到"报成成功 —— 用户以为登录好了,
        下次搜索照样退回有损档, 而界面一句错都不报。
        """
        session = _FakeSession({bilibili_login.POLL_URL: {
            "code": 0, "data": {"code": 0, "message": "", "url": "https://www.bilibili.com/"},
        }})
        result = bilibili_login.check("k", session=session)["result"]
        self.assertEqual(result["status"], "failed")
        self.assertNotIn("cookie", result)

    def test_unregistered_code_falls_back_with_real_message(self):
        """未登记的状态码落 failed 并带上游原因, 不许只显示笼统的"登录失败"。"""
        session = _FakeSession({bilibili_login.POLL_URL: {
            "code": 0, "data": {"code": 86001, "message": "账号被风控", "url": ""},
        }})
        result = bilibili_login.check("k", session=session)["result"]
        self.assertEqual(result["status"], "failed")
        self.assertIn("账号被风控", result["message"])
        self.assertIn("86001", result["message"])

    def test_expired_and_scanned_codes_map_correctly(self):
        # 86038=已失效、86090=已扫码未确认(写反会让扫码后立刻被判过期并停止轮询)。
        for code, expected in ((86038, "expired"), (86090, "scanned")):
            session = _FakeSession({bilibili_login.POLL_URL: {
                "code": 0, "data": {"code": code, "message": "x", "url": ""},
            }})
            result = bilibili_login.check("k", session=session)["result"]
            self.assertEqual(result["status"], expected, code)

    def test_outer_nonzero_code_reports_upstream_message(self):
        """外层 code!=0 且 data=null 时必须报 failed 并带上游原因, 不得读成内层 code=0。"""
        session = _FakeSession({bilibili_login.POLL_URL: {
            "code": -509, "message": "请求过于频繁", "data": None,
        }})
        result = bilibili_login.check("k", session=session)["result"]
        self.assertEqual(result["status"], "failed")
        self.assertIn("请求过于频繁", result["message"])
        self.assertIn("-509", result["message"])
        self.assertEqual(result["extra"]["upstream_code"], "-509")

    def test_missing_key_raises(self):
        with self.assertRaises(ValueError):
            bilibili_login.check("")


class BilibiliCookieWhitelistTests(unittest.TestCase):
    def test_only_credential_names_are_collected(self):
        """响应头会带一堆与登录无关的(bili_ticket/buvid3); 全收会让 cookie 虚高。"""
        class _Cookies:
            def items(self):
                return [
                    ("SESSDATA", "s"), ("bili_jct", "j"),
                    ("bili_ticket", "IGNORE"), ("buvid3", "IGNORE"), ("sid", "x"),
                ]

        class _Response:
            cookies = _Cookies()

        collected = bilibili_login._session_cookies(_Response())
        self.assertEqual(sorted(collected), ["SESSDATA", "bili_jct", "sid"])


class BilibiliQRSidecarWiringTests(unittest.TestCase):
    """qr.py 的 create/check 必须真的分派到 bilibili_login。

    这条曾经断过: qr.py 加了分支但 bilibili_login.py 没落盘, import 直接失败 ——
    接线与实现必须同时在位。
    """

    def test_qr_create_dispatches_to_bilibili(self):
        native = {"challenge": {"source": "bilibili", "key": "K", "url": "https://x"}}
        with mock.patch.object(bilibili_login, "create", return_value=native) as create:
            result = qr_module.create({"source": "bilibili"})
        self.assertEqual(result, native)
        create.assert_called_once()

    def test_qr_check_dispatches_to_bilibili(self):
        native = {"result": {"source": "bilibili", "status": "waiting"}}
        with mock.patch.object(bilibili_login, "check", return_value=native) as check:
            result = qr_module.check({"source": "bilibili", "key": "K"})
        self.assertEqual(result, native)
        check.assert_called_once_with("K", session=None)

    def test_existing_sources_still_dispatch_correctly(self):
        """加 bilibili 分支不得改变 netease/qq 的既有分派。"""
        with mock.patch.object(bilibili_login, "create") as bili:
            with mock.patch.object(qr_module, "_eapi_post", return_value=({"unikey": "N"}, {})):
                result = qr_module.create({"source": "netease"})
        self.assertEqual(result["challenge"]["source"], "netease")
        bili.assert_not_called()

    def test_unknown_source_still_rejected(self):
        with self.assertRaises(ValueError):
            qr_module.create({"source": "kugou"})


if __name__ == "__main__":
    unittest.main()