"""互联网档案馆(Internet Archive)原生搜索与取址。

为什么需要它: archive.org 的 netlabels / etree / 78rpm 等馆藏里有大量
**公共版权 / 独立厂牌 / 现场录音**, 且常有真 FLAC —— 这是与登录会员体系无关的
合法无损来源。它不在 Charles 快照里, 所以按 Melodex 原生源的方式实现。

检索是"条目级"的: 一个条目可能是一首单曲, 也可能是一整场演唱会。搜索阶段并发
取回条目的文件清单, 按格式权重挑出每首歌最高的一档音频, 把条目展开成曲目,
保证前端拿到的仍然是"一首歌一条结果"。

接口(2026-12-11 实测):
  检索: GET https://archive.org/advancedsearch.php?q=...&output=json
  条目: GET https://archive.org/metadata/<identifier>  (files 里含 format/size/length)
  直链: https://archive.org/download/<identifier>/<name>  (公开文件, 支持 Range)

全部是公开文件, 不需要账号; 国内网络通常要能访问 archive.org 才能用。
失败只影响它自己, 不会拖累其它源。
"""

from __future__ import annotations

import logging
import math
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from urllib.parse import quote

import requests

from .collection_common import strict_integer, strict_string


LOGGER = logging.getLogger(__name__)

SEARCH_URL = "https://archive.org/advancedsearch.php"
METADATA_URL = "https://archive.org/metadata/{identifier}"
DOWNLOAD_URL = "https://archive.org/download/{identifier}/{name}"
COVER_URL = "https://archive.org/services/img/{identifier}"
COLLECTIONS = "netlabels OR audio_music OR 78rpm OR etree OR opensource_audio"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36"
)

# 条目里的音频格式 → 排序权重(越小越优先), 同一首只保留最高的一档。
_FORMAT_RANK = {
    "flac": 0,
    "vbr mp3": 1,
    "mp3": 2,
    "128kbps mp3": 3,
    "ogg vorbis": 4,
    "aiff": 5,
    "64kbps mp3": 9,
}
_SKIP_HINTS = ("spectrogram", "__ia_thumb")
_SKIP_SUFFIXES = ("_sample", "-sample", "_preview", ".sample")
LOSSLESS_EXTS = {"flac", "wav", "aiff", "aif", "ape", "alac"}
PLAYABLE_EXTS = LOSSLESS_EXTS | {"mp3", "ogg"}

# Melodex 的下载链路(DownloadSongDataWithTemplate)会把整个音频读进内存再落盘,
# archive.org 的"整场演唱会 / 3 小时合集"可能是几百 MB —— 超过 300MB 的文件
# 不进候选, 避免一次下载把 NAS 容器内存打满。流式播放不受此限制, 但搜索列表
# 里不出现, 用户就不会误点。
_MAX_FILE_BYTES = 300 * 1024 * 1024

_CACHE_TTL = 900
_MAX_METADATA_WORKERS = 6
_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_cache_lock = threading.Lock()

_LUCENE_SPECIAL = re.compile(r'([+\-&|!(){}\[\]^"~*?:\\/])')


def _request_headers() -> dict[str, str]:
    return {"User-Agent": USER_AGENT, "Accept": "application/json"}


def _proxies() -> dict[str, str] | None:
    """海外源的可选代理, 只作用于本模块的请求。

    archive.org 在国内会被 DNS 污染(实测解析到无效 IP, 直连必然失败),
    而 NAS 上的 Melodex 容器通常直连不出去。用 MELODEX_PROVIDER_FOREIGN_PROXY
    指向宿主 mihomo 的 LAN 地址(如 http://192.168.1.99:7890)即可;
    不设时保持直连, 不影响任何国内源。
    """
    proxy = os.environ.get("MELODEX_PROVIDER_FOREIGN_PROXY", "").strip()
    if not proxy:
        return None
    return {"http": proxy, "https": proxy}


def _clean_keyword(keyword: str) -> str:
    """用户输入会拼进 Lucene 查询, 按 Lucene 的规矩转义特殊字符。"""
    return _LUCENE_SPECIAL.sub(r"\\\1", strict_string(keyword)) or "music"


def _duration_seconds(value: Any) -> int:
    text = strict_string(value)
    if not text:
        return 0
    try:
        return max(0, int(float(text)))
    except ValueError:
        pass
    total = 0
    for part in text.split(":"):
        try:
            total = total * 60 + int(part)
        except ValueError:
            return 0
    return total


def _normalize_ext(name: str) -> str:
    text = strict_string(name)
    if "." not in text:
        return "mp3"
    return text.rsplit(".", 1)[-1].lower() or "mp3"


def _quality_from(bitrate: int) -> str:
    if bitrate >= 256:
        return "320k"
    if bitrate >= 160:
        return "192k"
    if bitrate > 0:
        return "128k"
    return "unknown"


def normalize_files(files: list[Any]) -> list[dict[str, Any]]:
    """把条目文件清单压成「每首歌一条最高音质文件」。"""
    best: dict[str, dict[str, Any]] = {}
    for raw in files or []:
        if not isinstance(raw, dict):
            continue
        name = strict_string(raw.get("name"))
        fmt = strict_string(raw.get("format")).lower()
        if not name or fmt not in _FORMAT_RANK or fmt == "64kbps mp3":
            continue
        lowered = name.lower()
        if any(hint in lowered for hint in _SKIP_HINTS):
            continue
        stem_lower = lowered.rsplit(".", 1)[0]
        if stem_lower.endswith(_SKIP_SUFFIXES):
            continue
        ext = _normalize_ext(name)
        if ext not in PLAYABLE_EXTS:
            continue
        stem = name.rsplit(".", 1)[0]
        size = strict_integer(raw.get("size"))
        if size > _MAX_FILE_BYTES:
            continue
        duration = _duration_seconds(raw.get("length"))
        # archive.org 不报码率, 用文件大小和时长算一个, 比按格式猜准。
        bitrate = int(size * 8 / duration / 1000) if size and duration else 0
        item = {
            "name": name,
            "stem": stem,
            "ext": ext,
            "format": fmt,
            "rank": _FORMAT_RANK[fmt],
            "size": size,
            "duration": duration,
            "bitrate": bitrate,
            "title": strict_string(raw.get("title")),
        }
        current = best.get(stem)
        if not current or item["rank"] < current["rank"]:
            best[stem] = item
    # 按文件名排序: 条目里的序号就是专辑曲序, 别让音质档位把顺序打散。
    return sorted(best.values(), key=lambda item: item["name"])


def _build_tracks(
    identifier: str,
    title: str,
    creator: str,
    files: list[dict[str, Any]],
    limit: int,
) -> list[dict[str, Any]]:
    songs: list[dict[str, Any]] = []
    single = len(files) == 1
    for item in files[: max(1, limit)]:
        file_title = item["title"] or item["stem"].replace("_", " ")
        track_title = title if single else (f"{title} · {file_title}" if title else file_title)
        lossless = item["ext"] in LOSSLESS_EXTS
        bitrate = 900 if lossless else (item["bitrate"] or 192)
        quality = "flac" if lossless else _quality_from(bitrate)
        name = item["name"]
        songs.append(
            {
                "id": f"{identifier}/{name}",
                "name": track_title or "未知曲目",
                "artist": creator or "Internet Archive",
                "album": title,
                "album_id": "",
                "duration": item["duration"],
                "size": item["size"],
                "bitrate": bitrate,
                "source": "internetarchive",
                "url": DOWNLOAD_URL.format(
                    identifier=quote(identifier, safe=""), name=quote(name, safe="/")
                ),
                "ext": item["ext"],
                "cover": COVER_URL.format(identifier=identifier),
                "link": f"https://archive.org/details/{identifier}",
                "extra": {
                    "identifier": identifier,
                    "file": name,
                    "quality": quality,
                    "page": f"https://archive.org/details/{identifier}",
                    **({"has_lossless": "1"} if lossless else {}),
                },
                "is_invalid": False,
                "is_vip": False,
            }
        )
    return songs


def _creator_text(value: Any) -> str:
    if isinstance(value, list):
        names = [strict_string(item) for item in value]
        return " / ".join(name for name in names if name)
    return strict_string(value)


def _metadata(identifier: str, session: Any) -> dict[str, Any] | None:
    now = time.time()
    with _cache_lock:
        cached = _cache.get(identifier)
        if cached and now - cached[0] < _CACHE_TTL:
            return cached[1]
    try:
        response = session.get(
            METADATA_URL.format(identifier=quote(identifier, safe="")),
            headers=_request_headers(),
            proxies=_proxies(),
            timeout=20,
        )
        response.raise_for_status()
        payload = response.json()
    except (requests.RequestException, ValueError):
        return None
    if not isinstance(payload, dict) or not payload.get("files"):
        return None
    with _cache_lock:
        _cache[identifier] = (now, payload)
        if len(_cache) > 400:
            cutoff = now - _CACHE_TTL
            for key, item in list(_cache.items()):
                if item[0] < cutoff:
                    _cache.pop(key, None)
    return payload


def _safe_identifier(value: str) -> bool:
    text = strict_string(value)
    return bool(text) and text not in {".", ".."} and "/" not in text and "\\" not in text and "://" not in text


def _safe_file_name(value: str) -> bool:
    text = strict_string(value)
    return bool(text) and ".." not in text and "\\" not in text and not text.startswith("/")


def search(
    keyword: str,
    limit: int = 20,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> list[dict[str, Any]]:
    """按条目检索并展开成曲目; 每个条目最多一次 metadata 请求。"""
    keyword = strict_string(keyword)
    limit = min(max(strict_integer(limit) or 20, 1), 100)
    if not keyword:
        return []
    client = session or requests.Session()
    query = (
        f"title:({_clean_keyword(keyword)}) AND mediatype:(audio) "
        f"AND collection:({COLLECTIONS})"
    )
    rows = str(max(6, min(limit, 8)))
    params = [
        ("q", query),
        ("fl[]", "identifier"),
        ("fl[]", "title"),
        ("fl[]", "creator"),
        ("rows", rows),
        ("page", "1"),
        ("output", "json"),
        ("sort[]", "downloads desc"),
    ]
    try:
        response = client.get(
            SEARCH_URL,
            params=params,
            headers=_request_headers(),
            proxies=_proxies(),
            timeout=20,
        )
        response.raise_for_status()
        payload = response.json()
    except (requests.RequestException, ValueError) as error:
        LOGGER.warning("[internetarchive] 搜索失败 keyword=%r: %s", keyword, error)
        raise

    body = payload.get("response") if isinstance(payload, dict) else None
    docs = [
        doc
        for doc in ((body or {}).get("docs") or [])
        if isinstance(doc, dict) and doc.get("identifier")
    ][:8]
    if not docs:
        LOGGER.info("[internetarchive] 搜索无命中 keyword=%r", keyword)
        return []

    with ThreadPoolExecutor(max_workers=min(_MAX_METADATA_WORKERS, len(docs))) as pool:
        metadata_list = list(
            pool.map(lambda doc: _metadata(strict_string(doc["identifier"]), client), docs)
        )

    per_item = max(1, math.ceil(limit / max(1, len(docs))))
    songs: list[dict[str, Any]] = []
    for doc, meta in zip(docs, metadata_list):
        if len(songs) >= limit:
            break
        if not meta:
            continue
        files = normalize_files(meta.get("files") or [])
        if not files:
            continue
        info = meta.get("metadata") if isinstance(meta.get("metadata"), dict) else {}
        title = strict_string(info.get("title") or doc.get("title")) or "未知曲目"
        creator = _creator_text(info.get("creator") or doc.get("creator"))
        songs.extend(
            _build_tracks(
                identifier=strict_string(doc["identifier"]),
                title=title,
                creator=creator,
                files=files,
                limit=min(per_item, limit - len(songs)),
            )
        )
    return songs


def resolve_by_id(
    song_id: str,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> dict[str, Any]:
    """按 `identifier/name` 拼下载直链(archive.org 的直链是确定性的)。"""
    identifier, _, name = strict_string(song_id).partition("/")
    if not _safe_identifier(identifier) or not _safe_file_name(name):
        LOGGER.warning("[internetarchive] 拒绝非法文件 id: %r", song_id)
        return {"url": "", "ext": ""}
    url = DOWNLOAD_URL.format(
        identifier=quote(identifier, safe=""), name=quote(name, safe="/")
    )
    return {"url": url, "ext": _normalize_ext(name)}
