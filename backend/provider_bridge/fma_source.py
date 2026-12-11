"""Free Music Archive(CC 授权)原生搜索与取址。

为什么需要它: Melodex 的 provider 白名单只放行 Charles 快照内的源, FMA 不在其中 ——
但它是一个**完全公开、无需账号、部分曲目提供 FLAC** 的 CC 音乐库, 与已有的 jamendo
同类, 是"合法无损来源"里成本最低的一个。实现参考 musicdl 快照对 FMA 的解析方式,
不改动快照。

接口(2026-12-11 实测):
  搜索: GET https://freemusicarchive.org/search?quicksearch=<kw>&pageSize=20&page=1
        每个结果行内嵌 `data-track-info='{...}'` JSON, 含 id / title / artistName / url。
        注意 pageSize 只认 20, 传别的会被 302 重定向回 pageSize=20。
  取址: GET 曲目页, 同一段 JSON 里多出 `fileUrl`(真实音频直链, 在
        files.freemusicarchive.org, 实测 206 + Accept-Ranges: bytes)。
        搜索页里的 `downloadUrl` 需要登录(302 到 /login), 不能用。

许可: FMA 上逐首许可不同(CC 系列), 代码不假定任何使用范围; 界面与 README 里
只把它当作"来源", 具体许可以曲目页声明为准。
"""

from __future__ import annotations

import html
import json
import logging
import os
import re
from typing import Any

import requests

from .collection_common import strict_integer, strict_string


LOGGER = logging.getLogger(__name__)

SEARCH_URL = "https://freemusicarchive.org/search"
HOMEPAGE = "https://freemusicarchive.org"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36"
)

# 行内 JSON 用单引号包起来, 值里可能出现转义字符。
_INFO_RE = re.compile(r"data-track-info='((?:[^'\\]|\\.)*)'")
_CLOCK_RE = re.compile(r"\b(\d{1,2}):([0-5]\d)\b")
_IMAGE_RE = re.compile(r'src="(https://freemusicarchive\.org/image/\?[^"]+)"')
# 站点会把 /image/ 接口的图转成 WebP, 原图放在 files 子域, 按 file= 参数拼回去。
_ORIGINAL_BASE = "https://files.freemusicarchive.org/storage-freemusicarchive-org/"
_DUPLICATE_SLASH_RE = re.compile(r"/{2,}")

LOSSLESS_EXTS = {"flac", "wav", "aiff", "aif", "ape", "alac"}


def _request_headers() -> dict[str, str]:
    return {"User-Agent": USER_AGENT, "Referer": HOMEPAGE + "/"}


def _proxies() -> dict[str, str] | None:
    """海外源的可选代理, 只作用于本模块的请求。

    为什么需要: 生产环境(NAS 容器)直连 archive.org 会被 DNS 污染到无效 IP,
    FMA 也未必稳定; 而容器本身通常没有配置全局代理。用
    MELODEX_PROVIDER_FOREIGN_PROXY 指向宿主的 mihomo LAN 地址即可, 不设时保持
    直连 —— 不影响任何国内源(它们不经过这里)。
    """
    proxy = os.environ.get("MELODEX_PROVIDER_FOREIGN_PROXY", "").strip()
    if not proxy:
        return None
    return {"http": proxy, "https": proxy}


def _iter_track_infos(markup: str) -> list[tuple[int, int, dict[str, Any]]]:
    """按出现顺序返回 (start, end, item), 解析失败的行直接跳过。"""
    infos: list[tuple[int, int, dict[str, Any]]] = []
    for match in _INFO_RE.finditer(markup or ""):
        try:
            item = json.loads(html.unescape(match.group(1)))
        except (json.JSONDecodeError, TypeError):
            continue
        if isinstance(item, dict):
            infos.append((match.start(), match.end(), item))
    return infos


def parse_search_page(markup: str, limit: int) -> list[dict[str, Any]]:
    """把搜索结果页拆成 song dict; 行尾的 mm:ss 就是曲目时长。"""
    infos = _iter_track_infos(markup)
    songs: list[dict[str, Any]] = []
    for index, (start, end, item) in enumerate(infos):
        if len(songs) >= limit:
            break
        page_url = strict_string(item.get("url"))
        if not page_url.startswith("http"):
            continue
        tail_end = infos[index + 1][0] if index + 1 < len(infos) else end + 800
        clock = _CLOCK_RE.search(markup[end:tail_end])
        duration = int(clock.group(1)) * 60 + int(clock.group(2)) if clock else 0
        title = strict_string(item.get("title")) or "未知曲目"
        artist = strict_string(item.get("artistName")) or "Free Music Archive"
        songs.append(
            {
                "id": page_url,
                "name": title,
                "artist": artist,
                "album": strict_string(item.get("albumTitle")),
                "album_id": "",
                "duration": duration,
                "size": 0,
                "bitrate": 0,
                "source": "fma",
                # 搜索页不解析音频直链(要多打一次曲目页), 交给 /v1/resolve 按 id 取。
                "url": "",
                "ext": "",
                "cover": "",
                "link": page_url,
                "extra": {"page": page_url},
                # 有曲目页就可以尝试取址; 真拿不到时由验活/播放链路判 invalid。
                "is_invalid": False,
                "is_vip": False,
            }
        )
    return songs


def extract_track_info(markup: str, page_url: str) -> dict[str, Any]:
    """从曲目页取回带 fileUrl 的那条 JSON。

    优先按 url 字段匹配; 取不到时退回"页面上第一条带 fileUrl 的记录" ——
    曲目页只讲一首歌, 这仍然精确。
    """
    fallback: dict[str, Any] = {}
    for _, _, item in _iter_track_infos(markup):
        if strict_string(item.get("url")) == page_url:
            return item
        if not fallback and strict_string(item.get("fileUrl")):
            fallback = item
    return fallback


def extract_cover_url(markup: str) -> str:
    """从曲目页取封面: 优先原始文件, 拿不到再用 /image/ 接口。"""
    match = _IMAGE_RE.search(markup or "")
    if not match:
        return ""
    url = html.unescape(match.group(1))
    files = requests.utils.urlparse(url)
    # 不做 parse_qs 的完整解析: 只需要 file= 参数
    query = files.query or ""
    for part in query.split("&"):
        key, _, value = part.partition("=")
        if key == "file" and value.startswith("images/"):
            return _ORIGINAL_BASE + value
    return url


def normalize_ext(name: str) -> str:
    text = strict_string(name).lower() if name else ""
    if "." not in text:
        return "mp3"
    ext = text.rsplit(".", 1)[-1]
    if ext in {"m4a", "aac"}:
        return "m4a" if ext == "m4a" else "aac"
    return ext or "mp3"


def _safe_page_url(value: str) -> str:
    """只接受 FMA 自己的曲目页, 防止别的 id 被当成任意 URL 请求(SSRF)。"""
    page = strict_string(value)
    if not page.startswith(("http://", "https://")):
        return ""
    parsed = requests.utils.urlparse(page)
    host = (parsed.hostname or "").lower()
    if host not in {"freemusicarchive.org", "www.freemusicarchive.org"}:
        return ""
    # 搜索 JSON 里偶见 `music/love-666//turn-it-up/` 这种脏路径, 折叠重复斜杠。
    path = _DUPLICATE_SLASH_RE.sub("/", parsed.path or "/")
    return requests.utils.urlunparse((parsed.scheme, parsed.netloc, path, "", parsed.query, ""))


def _build_target(page_url: str, info: dict[str, Any]) -> dict[str, Any]:
    file_url = strict_string(info.get("fileUrl"))
    if not file_url.startswith("http"):
        return {"url": "", "ext": ""}
    ext = normalize_ext(file_url.split("?", 1)[0])
    return {"url": file_url, "ext": ext}


def search(
    keyword: str,
    limit: int = 20,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> list[dict[str, Any]]:
    """按关键词搜索 FMA; 每首只打一次搜索页请求。"""
    keyword = strict_string(keyword)
    limit = min(max(strict_integer(limit) or 20, 1), 100)
    if not keyword:
        return []
    client = session or requests.Session()
    try:
        response = client.get(
            SEARCH_URL,
            params={"quicksearch": keyword, "pageSize": 20, "page": 1},
            headers=_request_headers(),
            proxies=_proxies(),
            timeout=20,
        )
        response.raise_for_status()
    except requests.RequestException as error:
        LOGGER.warning("[fma] 搜索失败 keyword=%r: %s", keyword, error)
        raise
    songs = parse_search_page(response.text, limit)
    if not songs:
        LOGGER.info("[fma] 搜索无命中 keyword=%r", keyword)
    return songs


def resolve_by_id(
    song_id: str,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> dict[str, Any]:
    """按曲目页 URL 解析真实音频直链(fileUrl)。

    失败返回 {"url": "", "ext": ""}, 由 Go 侧回退搜索取址 —— 与 /v1/resolve
    的约定一致: 这里不抛错, 一次上游抖动不该把整条播放链路变成 502。
    """
    page_url = _safe_page_url(song_id)
    if not page_url:
        LOGGER.warning("[fma] 拒绝非 FMA 曲目页 id: %r", song_id)
        return {"url": "", "ext": ""}
    client = session or requests.Session()
    try:
        response = client.get(
            page_url, headers=_request_headers(), proxies=_proxies(), timeout=20
        )
        response.raise_for_status()
    except requests.RequestException as error:
        LOGGER.warning("[fma] 曲目页解析失败 id=%r: %s", song_id, error)
        return {"url": "", "ext": ""}
    info = extract_track_info(response.text, page_url)
    target = _build_target(page_url, info)
    if target["url"]:
        cover = extract_cover_url(response.text)
        if cover:
            target["cover"] = cover
    return target
