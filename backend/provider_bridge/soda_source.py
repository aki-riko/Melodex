"""汽水音乐原生源（搜索 / 按 ID 取址 / 歌词）。

为什么需要它：Charles 快照的 SodaMusicClient 打的是
``https://api.qishui.com/luna/pc/search/track``。汽水从 **2026-08-09** 起给
``/luna/*`` 加了字节系签名校验（``X-Helios`` / ``X-Medusa``），不带签名一律
``HTTP 200 + 0 字节`` —— 快照解析不到 ``result_groups``，于是汽水搜索结果恒为空。
这不是接口下线，多个开源项目（musicdl issue #97、Mineradio #451/#452）都是同一结论。

签名由官方客户端内置的 ``bdms.node``（N-API 模块）生成，纯 Python 无法复刻。
本模块因此把签名交给一个独立的 Node 签名服务（见 ``soda_signer/``），自己只负责
请求构造与响应解析：

    provider ──POST /sign {url, header_lines}──▶ soda-signer（Windows，加载 bdms.node）
    provider ◀──── {headers: {X-Helios, X-Medusa}} ────

部署前提（缺一不可，缺了就抛 SodaSignerUnavailable，不会静默返回空列表）：
  · 环境变量 ``MELODEX_SODA_SIGNER_URL`` 指向签名服务；
  · 签名服务绑定局域网地址时，``MELODEX_SODA_SIGNER_TOKEN`` 与它一致。

音频是 ``cenc-aes-ctr`` 加密的：这里只返回播放地址与 ``play_auth``，
真正的解密在 Go 侧（``core/soda_decrypt.go``，下载与播放两条链路都已接好）。
"""

from __future__ import annotations

import gzip
import json
import logging
import os
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from urllib.parse import urlencode

import requests

from .collection_common import strict_integer, strict_string
from .status_recorder import StatusRecorder

LOGGER = logging.getLogger(__name__)

API_BASE = "https://api.qishui.com"
SEARCH_PATH = "/luna/pc/search/track"
TRACK_PATH = "/luna/pc/track_v2"

SIGNER_URL_ENV = "MELODEX_SODA_SIGNER_URL"
SIGNER_TOKEN_ENV = "MELODEX_SODA_SIGNER_TOKEN"
VERSION_ENV = "MELODEX_SODA_VERSION"
VERSION_CODE_ENV = "MELODEX_SODA_VERSION_CODE"

DEFAULT_VERSION = "3.9.0"
DEFAULT_VERSION_CODE = "30090000"
REQUEST_TIMEOUT = 15
RESOLVE_CONCURRENCY = 4
PAGE_SIZE = 20

_status = StatusRecorder()


class SodaSignerUnavailable(ValueError):
    """签名服务未配置 / 不可达。必须向上抛，不能吞成空结果。

    继承 ValueError 而不是 RuntimeError: sidecar 只对 ValueError 把真实原因
    回传给 Go 侧(server.py), 否则「请运行 soda_signer」的明确提示会变成笼统的
    provider request failed。
    """


def _record_status(**fields: Any) -> None:
    _status.record(**fields)


def status() -> dict[str, Any]:
    snapshot = _status.snapshot()
    snapshot["signer_configured"] = signer_configured()
    return snapshot


def signer_configured() -> bool:
    return bool(strict_string(os.environ.get(SIGNER_URL_ENV)))


def signer_url() -> str:
    return strict_string(os.environ.get(SIGNER_URL_ENV)).rstrip("/")


def _version() -> str:
    return strict_string(os.environ.get(VERSION_ENV)) or DEFAULT_VERSION


def _version_code() -> str:
    return strict_string(os.environ.get(VERSION_CODE_ENV)) or DEFAULT_VERSION_CODE


def _user_agent() -> str:
    return f"LunaPC/{_version()}({_version_code()})"


def _signer_headers() -> dict[str, str]:
    token = strict_string(os.environ.get(SIGNER_TOKEN_ENV))
    return {"X-Melodex-Signer-Token": token} if token else {}


_session = requests.Session()
_device_lock = threading.Lock()
_device_id = ""


def _require_signer() -> str:
    if not signer_configured():
        raise SodaSignerUnavailable(
            f"汽水音乐需要签名服务：请运行 soda_signer/ 并设置 {SIGNER_URL_ENV}"
            "（bdms.node 需从官方客户端自行复制，见 soda_signer/README.md）"
        )
    return signer_url()


def _fetch_device_id() -> str:
    """从签名服务拿 device_id；请求必须带同一个值，签名才会被接受。"""
    global _device_id
    with _device_lock:
        if _device_id:
            return _device_id
        base = _require_signer()
        try:
            response = _session.get(
                f"{base}/health", headers=_signer_headers(), timeout=5
            )
            response.raise_for_status()
            payload = response.json()
        except Exception as error:  # noqa: BLE001 - 统一转成可读的不可用错误
            raise SodaSignerUnavailable(
                f"汽水签名服务不可达（{base}）: {error}"
            ) from error
        device_id = strict_string(payload.get("device_id"))
        if not device_id:
            raise SodaSignerUnavailable("汽水签名服务未返回 device_id")
        _device_id = device_id
        return device_id


def reset_for_tests() -> None:
    """测试用：清空缓存的 device_id / 会话状态。"""
    global _device_id
    with _device_lock:
        _device_id = ""


def _remember_device_id(value: Any) -> None:
    """以签名服务实际使用的 device_id 为准；换设备号/重建状态卷后自愈。"""
    device_id = strict_string(value)
    if not device_id:
        return
    global _device_id
    with _device_lock:
        _device_id = device_id


def _sign(url: str, headers: dict[str, str]) -> dict[str, str]:
    base = _require_signer()
    lines = "\r\n".join(f"{key}\r\n{value}" for key, value in headers.items())
    try:
        response = _session.post(
            f"{base}/sign",
            json={"url": url, "header_lines": lines},
            headers=_signer_headers(),
            timeout=5,
        )
        response.raise_for_status()
        payload = response.json()
    except Exception as error:  # noqa: BLE001
        raise SodaSignerUnavailable(f"汽水签名失败: {error}") from error
    _remember_device_id(payload.get("device_id"))
    signature = payload.get("headers") or {}
    signed = dict(headers)
    signed.update({str(key): str(value) for key, value in signature.items()})
    return signed


def _common_params(device_id: str) -> dict[str, str]:
    return {
        "aid": "386088",
        "app_name": "luna_pc",
        "region": "cn",
        "geo_region": "cn",
        "os_region": "cn",
        "sim_region": "",
        "device_id": device_id,
        "cdid": "",
        "iid": device_id,
        "version_name": _version(),
        "version_code": _version_code(),
        "channel": "official",
        "build_mode": "master",
        "network_carrier": "",
        "ac": "wifi",
        "tz_name": "Asia/Shanghai",
        "resolution": "",
        "device_platform": "windows",
        "device_type": "Windows",
        "os_version": "Windows 11",
        "fp": device_id,
    }


def _get_json(url: str) -> dict[str, Any]:
    headers = _sign(url, {"user-agent": _user_agent()})
    response = _session.get(url, headers=headers, timeout=REQUEST_TIMEOUT)
    response.raise_for_status()
    if not response.content:
        raise RuntimeError("汽水上游返回空响应（签名可能未被接受）")
    if response.content[:2] == b"\x1f\x8b":
        return json.loads(gzip.decompress(response.content).decode("utf-8"))
    return response.json()


def _search_url(keyword: str, cursor: str = "0") -> str:
    params = _common_params(_fetch_device_id())
    params.update(
        {
            "q": keyword,
            "cursor": cursor,
            "search_id": "",
            "search_method": "input",
            "debug_params": "",
            "from_search_id": "",
            "search_scene": "",
        }
    )
    return f"{API_BASE}{SEARCH_PATH}?{urlencode(params)}"


def _track_url(track_id: str) -> str:
    params = _common_params(_fetch_device_id())
    params.update({"track_id": track_id, "media_type": "track", "queue_type": ""})
    return f"{API_BASE}{TRACK_PATH}?{urlencode(params)}"


def _cover_url(track: dict[str, Any]) -> str:
    album = track.get("album") or {}
    cover = album.get("url_cover") or {}
    urls = cover.get("urls") or []
    uri = strict_string(cover.get("uri"))
    if not urls or not uri:
        return ""
    # 字节系图片 CDN 不接受裸资源路径(实测 400), 必须带图片处理后缀。
    # 用 ~c5_500x500.webp(实测 6~21KB webp); 不用 url_cover.template_prefix 的
    # "-image.image" 后缀 —— 那是 8.5MB 原图, 会把封面磁盘缓存吃满。
    return f"{strict_string(urls[0])}{uri}~c5_500x500.webp"


def _artist_names(track: dict[str, Any]) -> str:
    names = []
    for artist in track.get("artists") or []:
        if isinstance(artist, dict) and strict_string(artist.get("name")):
            names.append(strict_string(artist.get("name")))
    return ", ".join(names)


def _iter_tracks(payload: dict[str, Any]):
    for group in payload.get("result_groups") or []:
        if not isinstance(group, dict):
            continue
        for item in group.get("data") or []:
            if not isinstance(item, dict):
                continue
            entity = item.get("entity") or {}
            track = entity.get("track") or {}
            if isinstance(track, dict) and strict_string(track.get("id")):
                yield track


def _best_play_info(entries: list[Any]) -> dict[str, Any] | None:
    playable = [
        entry
        for entry in entries
        if isinstance(entry, dict)
        and (strict_string(entry.get("MainPlayUrl")) or strict_string(entry.get("BackupPlayUrl")))
    ]
    if not playable:
        return None
    return max(playable, key=lambda entry: strict_integer(entry.get("Bitrate")))


def _resolve_play(track_id: str) -> dict[str, Any]:
    """按 ID 取播放地址：track_v2 → url_player_info → PlayInfoList 最高档。"""
    detail = _get_json(_track_url(track_id))
    player = detail.get("track_player") or {}
    player_info_url = strict_string(player.get("url_player_info"))
    if not player_info_url:
        return {}
    info = _get_json(player_info_url)
    result = info.get("Result") or {}
    data = result.get("Data") or {}
    best = _best_play_info(data.get("PlayInfoList") or [])
    if not best:
        return {}
    url = strict_string(best.get("MainPlayUrl")) or strict_string(best.get("BackupPlayUrl"))
    return {
        "url": url,
        "play_auth": strict_string(best.get("PlayAuth")),
        "ext": strict_string(best.get("Format")).removeprefix(".").lower() or "m4a",
        "size": strict_integer(best.get("Size")),
        "bitrate": strict_integer(best.get("Bitrate")),
        "duration": strict_integer(best.get("Duration")),
    }


def _safe_resolve(track_id: str) -> dict[str, Any]:
    try:
        return _resolve_play(track_id)
    except SodaSignerUnavailable:
        raise
    except Exception as error:  # noqa: BLE001 - 单首取址失败不影响整页结果
        LOGGER.info("[soda] 取址失败 id=%s: %s", track_id, error)
        return {}


def _payload(track: dict[str, Any], resolution: dict[str, Any], rank: int) -> dict[str, Any]:
    url = strict_string(resolution.get("url"))
    extra: dict[str, str] = {
        "_rank": str(rank),
        "provider": "melodex-soda",
    }
    play_auth = strict_string(resolution.get("play_auth"))
    if play_auth:
        extra["play_auth"] = play_auth
    return {
        "id": strict_string(track.get("id")),
        "name": strict_string(track.get("name")),
        "artist": _artist_names(track),
        "album": strict_string((track.get("album") or {}).get("name")),
        "album_id": "",
        "duration": strict_integer(strict_integer(track.get("duration")) / 1000),
        "size": strict_integer(resolution.get("size")),
        "bitrate": strict_integer(resolution.get("bitrate")) // 1000,
        "source": "soda",
        "url": url,
        "ext": strict_string(resolution.get("ext")) or "m4a",
        "cover": _cover_url(track),
        "link": "",
        "extra": extra,
        "is_invalid": not url,
        "is_vip": False,
    }


def search(
    keyword: str,
    limit: int = 20,
    *,
    cookie: str = "",
    search_type: int = 0,
) -> list[dict[str, Any]]:
    """原生搜歌。

    搜索只发一次带签名的请求；每首的播放地址并发取（``RESOLVE_CONCURRENCY``）。
    取不到地址的单首保留元数据并标 ``is_invalid``，由前端验活/自动换源处理，
    不因为一首失败丢掉整页。

    未配置签名服务时抛 ``SodaSignerUnavailable``：Go 侧会把该源标成失败，
    日志里能直接看到原因；返回空列表则会被误读成「这个词没歌」。
    """
    keyword = strict_string(keyword)
    limit = min(max(strict_integer(limit) or 20, 1), PAGE_SIZE)
    if not keyword:
        return []
    try:
        payload = _get_json(_search_url(keyword))
    except SodaSignerUnavailable:
        raise
    except Exception as error:
        LOGGER.warning("[soda] 搜索失败 keyword=%r: %s", keyword, error)
        _record_status(keyword=keyword, candidates=0, playable=0, empty_reason="request_failed")
        raise

    tracks = list(_iter_tracks(payload))[:limit]
    if not tracks:
        LOGGER.info("[soda] 搜索无命中 keyword=%r", keyword)
        _record_status(keyword=keyword, candidates=0, playable=0, empty_reason="no_match")
        return []

    with ThreadPoolExecutor(max_workers=min(RESOLVE_CONCURRENCY, len(tracks))) as pool:
        resolutions = list(pool.map(lambda item: _safe_resolve(strict_string(item.get("id"))), tracks))

    payloads = [
        _payload(track, resolution, rank)
        for rank, (track, resolution) in enumerate(zip(tracks, resolutions))
    ]
    playable = sum(1 for item in payloads if not item["is_invalid"])
    LOGGER.info("[soda] 命中 %d 首，取到地址 %d 首 keyword=%r", len(payloads), playable, keyword)
    _record_status(
        keyword=keyword, candidates=len(payloads), playable=playable, empty_reason=""
    )
    return payloads


def resolve_by_id(song_id: str, cookie: str = "") -> dict[str, str]:
    """按 ID 直接取址（播放/下载走这条，避免整次关键词搜索）。"""
    song_id = strict_string(song_id)
    if not song_id:
        return {"url": "", "ext": ""}
    try:
        resolution = _resolve_play(song_id)
    except SodaSignerUnavailable:
        raise
    except Exception as error:  # noqa: BLE001 - 单首按 ID 失败由调用方回退搜索
        LOGGER.warning("[soda] 按 ID 取址失败 id=%s: %s", song_id, error)
        return {"url": "", "ext": ""}
    return {
        "url": strict_string(resolution.get("url")),
        "ext": strict_string(resolution.get("ext")),
        "play_auth": strict_string(resolution.get("play_auth")),
    }


def fetch_lyric(song_id: str, cookie: str = "") -> str:
    """歌词：track_v2 响应里的 ``lyric.content``。

    汽水返回的是**逐字 KRC**（``[行起ms,行时长ms]<词偏移ms,词时长ms,0>字...``），
    不是前端 ``parseLRC`` 认识的 ``[mm:ss.xxx]`` 格式，所以这里转成逐字 LRC：
    每个词一个绝对时间戳，行首时间戳由行起给出，前端据此做卡拉OK填色。
    """
    song_id = strict_string(song_id)
    if not song_id:
        return ""
    try:
        detail = _get_json(_track_url(song_id))
    except SodaSignerUnavailable:
        raise
    except Exception as error:  # noqa: BLE001 - 取歌词尽力而为, 失败返回空串
        LOGGER.warning("[soda] 取歌词失败 id=%s: %s", song_id, error)
        return ""
    lyric = detail.get("lyric") or {}
    content = strict_string(lyric.get("content"))
    if not content:
        return ""
    return krc_to_lrc(content)


_KRC_LINE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_KRC_WORD = re.compile(r"<(\d+),(\d+),\d+>([^<]*)")


def _lrc_time(milliseconds: int) -> str:
    milliseconds = max(int(milliseconds), 0)
    minutes, remainder = divmod(milliseconds, 60_000)
    seconds, millis = divmod(remainder, 1000)
    return f"[{minutes:02d}:{seconds:02d}.{millis:03d}]"


def krc_to_lrc(content: str) -> str:
    """把汽水逐字 KRC 转成前端 ``parseLRC`` 能解析的逐字 LRC。

    - ``[14690,6530]<0,210,0>故<210,200,0>事`` →
      ``[00:14.690]故[00:14.900]事``
    - 没有词级标记的行按行级 LRC 输出；
    - 无法识别的行原样跳过，绝不让格式问题抛异常影响播放。
    """
    lines: list[str] = []
    for raw_line in str(content or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _KRC_LINE.match(line)
        if not match:
            # 已经是普通 LRC 或别的文本：保留原行（能解析就解析，不能就算了）。
            lines.append(line)
            continue
        start_ms = int(match.group(1))
        rest = match.group(3)
        words = _KRC_WORD.findall(rest)
        if not words:
            text = rest.strip()
            if text:
                lines.append(f"{_lrc_time(start_ms)}{text}")
            continue
        pieces = []
        for offset, _duration, text in words:
            if not text:
                continue
            pieces.append(f"{_lrc_time(start_ms + int(offset))}{text}")
        if pieces:
            lines.append("".join(pieces))
    return "\n".join(lines)


__all__ = [
    "SodaSignerUnavailable",
    "fetch_lyric",
    "reset_for_tests",
    "resolve_by_id",
    "search",
    "signer_configured",
    "signer_url",
    "status",
]
