"""Bilibili 扫码登录: passport 二维码协议(生成 → 轮询 → 从响应头收凭据)。

为什么需要它: bilibili 原先只有 Settings 的**手填 Cookie** 入口。手填要用户自己
开 F12、在 Application → Cookies 里逐个抄 SESSDATA/bili_jct —— 而这两个值一个是
登录态、一个是 CSRF token, 抄错任一都表现为"登录成功但取不到无损"。

## 协议(2026-12-17 逐端点实测, 匿名可用)

    GET https://passport.bilibili.com/x/passport-login/web/qrcode/generate
        -> {"code":0,"data":{"qrcode_key":"<32位>","url":"https://account.bilibili.com/h5/account-h5/auth/scan-web?...qrcode_key=<32位>&..."}}

    GET https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=<32位>
        -> {"code":0,"data":{"code":<内层状态>,"message":"未扫码","url":"","refresh_token":"","timestamp":0}}

★ **二维码本身 bilibili 不给图片**: generate 只回 `url`, 没有 image 端点
  (实测 `/x/passport-login/web/qrcode/png` 回 404; 扫码页是 SPA 空壳,
  HTML 里 `qrcode`/`QRCode`/`canvas` 计数全为 0, 由前端库自行绘制)。
  所以这里只回 `url`, 由前端 Settings 的
  `session.image_url ? <img> : <QRCodeCanvas value={session.url}>` 分支绘制 ——
  与 netease 同形(它也不给图片), **前端不需要改**。

## 两处与另两个源不同的地方(照抄会错)

1. **内层状态码与网易完全不同**: bilibili 用 86101(未扫码) 这类五位数,
   网易用 800/801/802/803, QQ 用 65/66/67。三套编号互不通用,
   所以不能复用 qr.py 的 QR_PHASE_BY_CODE —— 本模块自带一张表。
   ★ 未实测到的码一律落 failed 并带上 message, 不猜语义。
2. **凭据在 Set-Cookie 响应头, 不在 body**: 登录成功时 bilibili 把
   SESSDATA/bili_jct/DedeUserID 通过响应头下发(与 netease 的 803 同形,
   与 QQ 不同)。只读 body 会拿到"登录成功但没有凭据"。

## 只收白名单里的 cookie

响应头会带一堆与登录无关的(bili_ticket / buvid3 等)。全部存下来会让
cookie 体积虚高、且下次请求带上无关指纹; 只收真正决定登录态与取址的那几个。
"""

from __future__ import annotations

import logging
import json
from typing import Any
from urllib.parse import urlencode

import requests

from provider_bridge.bilibili_source import response_code
from provider_bridge.collection_common import integer, string
from provider_bridge.platform_http import USER_AGENT


LOGGER = logging.getLogger(__name__)

PASSPORT_BASE_URL = "https://passport.bilibili.com"
GENERATE_URL = PASSPORT_BASE_URL + "/x/passport-login/web/qrcode/generate"
POLL_URL = PASSPORT_BASE_URL + "/x/passport-login/web/qrcode/poll"

BILIBILI_HEADERS = {
    "User-Agent": USER_AGENT,
    "Referer": "https://www.bilibili.com/",
    "Origin": "https://www.bilibili.com",
    "Accept": "application/json, text/plain, */*",
}

# 内层状态码 → 前端阶段(语义见 bilibili-API-collect 扫码登录协议文档):
#   86101 未扫码; 86090 已扫码未确认; 86038 二维码已失效。
#   未登记的状态码不猜, 落 failed 时把上游 message 带进去。
BILIQR_PHASE_BY_CODE = {
    86038: "expired",   # 二维码已失效
    86101: "waiting",   # 未扫码(实测)
    86090: "scanned",   # 已扫码未确认
}
# 成功码不在上表: bilibili 成功时内层 code 为 0 且 url 非空(带 SESSDATA 的回跳地址)。

# 真正决定登录态/取址的凭据。其余(bili_ticket/buvid3 等)不收。
CREDENTIAL_COOKIE_NAMES = ("SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid")


def _session_cookies(response: Any) -> dict[str, str]:
    """从响应头收白名单里的凭据。

    bilibili 把登录凭据放在 Set-Cookie 里(见模块文档), 只读 body 会拿到空凭据。
    """
    cookies = getattr(response, "cookies", None)
    if cookies is None:
        return {}
    return {
        name: string(value)
        for name, value in (cookies.items() if hasattr(cookies, "items") else [])
        if name in CREDENTIAL_COOKIE_NAMES and string(value)
    }


def _get_json(url: str, params: dict[str, Any], *, session=None) -> tuple[dict[str, Any], Any]:
    client = session or requests.Session()
    response = client.get(url, params=params, headers=BILIBILI_HEADERS, timeout=30)
    response.raise_for_status()
    return json.loads(response.content.decode("utf-8")), response


def create(*, session=None) -> dict[str, Any]:
    """取二维码: 返回 qrcode_key 与扫码页 url(前端据此自行绘制)。"""
    payload, _ = _get_json(GENERATE_URL, {}, session=session)
    code = response_code(payload)
    if code != 0:
        raise ValueError(f"bilibili qrcode generate failed: code={code} message={string(payload.get('message'))}")
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    key = string(data.get("qrcode_key"))
    url = string(data.get("url"))
    if not key:
        # 上游没给 key 时把真实返回带进异常, 否则只会看到一句无从下手的 "no key"。
        raise ValueError(f"bilibili qrcode endpoint returned no qrcode_key: {data}")
    # url 缺省时用 key 自己拼: 扫码页只认 qrcode_key 这一个参数(实测)。
    if not url:
        url = (
            "https://account.bilibili.com/h5/account-h5/auth/scan-web?"
            + urlencode({"navhide": "1", "callback": "close", "qrcode_key": key, "from": ""})
        )
    return {"challenge": {"source": "bilibili", "key": key, "url": url}}


def check(key: str, *, session=None) -> dict[str, Any]:
    """轮询扫码状态; 成功时从响应头收 SESSDATA/bili_jct 等凭据。"""
    key = string(key)
    if not key:
        raise ValueError("bilibili QR key is required")
    client = session or requests.Session()
    response = client.get(
        POLL_URL,
        params={"qrcode_key": key},
        headers=BILIBILI_HEADERS,
        timeout=30,
    )
    response.raise_for_status()
    payload = json.loads(response.content.decode("utf-8"))
    meta = payload if isinstance(payload, dict) else {}
    outer_code = response_code(meta)
    if outer_code != 0:
        # 外层报错(如 -509 请求过于频繁 / -400 参数错)时 data 常为 null:
        # 不能把它当成内层 code=0, 更不能丢掉上游 message 让前端只看到笼统失败。
        outer_message = string(meta.get("message"))
        LOGGER.info("[bilibili] 扫码轮询外层错误 code=%s: %s", outer_code, outer_message)
        detail = f"{outer_message}（上游 code={outer_code}）" if outer_message else f"上游 code={outer_code}"
        return {"result": {
            "source": "bilibili",
            "key": key,
            "status": "failed",
            "message": detail,
            "cookies": {},
            "extra": {"upstream_code": str(outer_code)},
        }}
    data = meta.get("data") if isinstance(meta.get("data"), dict) else {}
    inner_code = response_code(data)
    message = string(data.get("message"))
    cookies = _session_cookies(response)

    # 成功判据: 内层 code=0 **且** 真的下发了凭据。
    # 只看 code=0 会把"扫码成功但凭据没收到"报成成功 —— 用户以为登录好了,
    # 下次搜索照样退回有损档, 而界面一句错都不报。
    phase = "success" if inner_code == 0 and cookies else BILIQR_PHASE_BY_CODE.get(inner_code, "failed")

    result: dict[str, Any] = {
        "source": "bilibili",
        "key": key,
        "status": phase,
        "message": message,
        "cookies": cookies,
        "extra": {"upstream_code": str(inner_code)},
    }
    if phase == "success":
        result["cookie"] = "; ".join(f"{name}={value}" for name, value in sorted(cookies.items()))
        result["extra"]["credential_source"] = "bilibili_passport_qr"
    elif phase == "failed":
        # 未登记的状态码必须带上真实原因, 否则前端只显示笼统的"登录失败,请重试"。
        LOGGER.info("[bilibili] 扫码轮询得到未登记状态码 %s: %s", inner_code, message)
        if message:
            result["message"] = f"{message}（上游 code={inner_code}）"
    return {"result": result}