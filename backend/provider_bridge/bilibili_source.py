"""Bilibili 搜索与播放地址(原生实现)。

为什么需要它: 快照 BilibiliMusicClient 的 `_search` 对**每一个分P**串行打两次请求
(`x/web-interface/view` 取 cid → `x/player/playurl` 取音频), 每个分P 还要再跑一次
`AudioLinkTester.test()`(HEAD, 失败再 GET 流)。一个 5 分P 的投稿就是 15+ 次串行往返,
20 条结果轻易超过 app 侧扇出预算被整源丢掉 —— 实测用户只勾 bilibili 时前台恒返回 0 首,
"放一会儿"再搜才命中后台补齐写好的缓存(2026-12-17 用户报的正是这个)。

本实现每首只打 **2 次**请求且**并发**(搜索 1 次 + 每首取址 1 次), 不做探活:
bilibili 的音频直链是带签名的 CDN 地址, 拿不到就是取址阶段直接判空, 不需要额外探测。

实测接口(2026-12-17, 匿名可用, 无需登录 cookie):
  - 搜索 `GET https://api.bilibili.com/x/web-interface/search/type`
    必须带 `search_type=video`(`search_type=music` 匿名回 `-1200 被降级过滤的请求`),
    实测 30KB / ~0.3s, 20 条。
  - 详情 `GET https://api.bilibili.com/x/web-interface/view?bvid=` 取分P 列表, ~0.25s。
  - 取址 `GET https://api.bilibili.com/x/player/playurl?fnval=16&bvid=&cid=`, ~0.2s。
    ★ `cid` 必须来自 view 的 `pages[].cid`; 传错 cid 回 `-404 啥都木有`。
    ★ 音频在 `data.dash.audio[]`(不是 flac/dolby —— 那两个匿名恒空),
    按 `bandwidth` 取最高档, 直链是 `.m4s`(MPEG-TS 容器, 按 m4a 上报)。

★ 歌名口径(与 provider 侧 app.bilibili_display_name 一致):
  快照用 `视频标题-分P名` 拼歌名, 而大量 UP 主的分P名就是导出文件名
  (`《蜂与你》纯享版-studio_video_1793156438498.mp4`)。这里在**构造时就剥掉**
  `-studio_video_<数字>` 段与结尾 `.mp4`, 与 app.py 的清洗规则保持一致 ——
  存量路径(歌单/收藏/播放历史)由 Go 侧 displaySongName 兜底, 新结果直接干净。
"""

from __future__ import annotations

from .status_recorder import StatusRecorder
from .collection_common import strict_string, strict_integer

import logging
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from urllib.parse import urlencode

import requests

from provider_bridge.platform_http import PlatformHTTP, USER_AGENT


LOGGER = logging.getLogger(__name__)

PROVIDER_COMMIT = "b4cecd9d450ede6f5c8d4df08763668256dfee58"

SEARCH_URL = "https://api.bilibili.com/x/web-interface/search/type"
VIEW_URL = "https://api.bilibili.com/x/web-interface/view"
PLAYURL_URL = "https://api.bilibili.com/x/player/playurl"

BILIBILI_HEADERS = {
    "Referer": "https://www.bilibili.com/",
    "Origin": "https://www.bilibili.com",
    "Accept": "application/json, text/plain, */*",
}

# 搜索参数取自快照 _constructsearchurls, 实测仍可用。
# `search_type` 必须是 video: music 匿名回 -1200(见模块文档)。
SEARCH_PARAMS = {
    "__refresh__": "true",
    "_extra": "",
    "page": 1,
    "page_size": 20,
    "platform": "pc",
    "highlight": "1",
    "context": "",
    "single_column": "0",
    "category_id": "",
    "dynamic_offset": "0",
    "preload": "true",
    "com2co": "true",
    "search_type": "video",
}

# bilibili 没有"会员曲/试听片段"这套限制(投稿即完整音频), 所以没有付费判定。
# 音频直链是 .m4s(MPEG-TS), 按 m4a 上报 —— 播放器/ffmpeg 都能解。
AUDIO_EXTENSION = "m4a"

# ★ 风控(2026-12-17 实测): bilibili 的搜索接口对**无 buvid cookie** 的请求间歇性回
#     `412 Precondition Failed` + 一个 HTML 错误页(不是 JSON)。同一关键词连续打 3 次
#     实测 2 次 412; 先访问一次首页拿到 buvid3 再带 cookie 打, 4/4 全部 200。
#     所以这里必须先取 buvid —— 不这么做的话"搜索偶发失败"会被上层读成
#     "这个关键词没货", 而真实原因丢失(与 netease/qq 的限流处理同一条纪律)。
HOME_URL = "https://www.bilibili.com/"
BUVID_COOKIE_NAMES = ("buvid3", "b_nut")

# 搜索结果的 title/author 带 `<em class="keyword">` 高亮标签, 必须剥掉。
_TAG_PATTERN = re.compile(r"<[^>]+>")
# 导出残留(与 app.bilibili_display_name / Go 侧 displaySongName 同一规则)。
_STUDIO_SUFFIX_PATTERN = re.compile(r"(?i)\.mp4$|-?studio_video_\d+-?")

_status = StatusRecorder()
_status_lock = threading.Lock()

# buvid 是**会话级**凭据: 取一次就够, 之后所有请求复用同一个 session。
# 按进程缓存(与 cookie 无关, 所以不区分用户); 取失败不缓存, 下次搜索会重试。
_buvid_session: Any | None = None
_buvid_lock = threading.Lock()


def _extract_buvid_cookie(response: Any) -> str:
    """从 Set-Cookie 响应头里取出 buvid 相关的 cookie 串。

    只看白名单里的名字 —— 把全部 cookie 回传给 API 会让请求指纹变得可疑。
    """
    cookies = getattr(response, "cookies", None)
    if cookies is None:
        return ""
    items = cookies.items() if hasattr(cookies, "items") else []
    pairs = [
        f"{name}={value}"
        for name, value in items
        if strict_string(name) in BUVID_COOKIE_NAMES
    ]
    return "; ".join(pairs)


def buvid_session() -> Any | None:
    """返回一个已带 buvid cookie 的 requests.Session(进程内复用)。

    取不到时返回 None —— 调用方照常请求, 只是可能撞上 412 风控,
    由 search() 的异常路径如实上报。**不吞掉失败**。
    """
    global _buvid_session
    if _buvid_session is not None:
        return _buvid_session
    with _buvid_lock:
        if _buvid_session is not None:
            return _buvid_session
        session = requests.Session()
        session.headers.update({"User-Agent": USER_AGENT, "Referer": "https://www.bilibili.com/"})
        try:
            response = session.get(HOME_URL, timeout=20)
            cookie = _extract_buvid_cookie(response)
        except Exception as error:
            LOGGER.warning("[bilibili] 取 buvid 失败(搜索可能撞上 412 风控): %s", error)
            return None
        if not cookie:
            LOGGER.warning("[bilibili] 首页未下发 buvid cookie(搜索可能撞上 412 风控)")
            return None
        session.headers["Cookie"] = cookie
        _buvid_session = session
        return session


def search_client(cookie: str = "", session: Any | None = None) -> PlatformHTTP:
    """构造带 buvid 的 HTTP 客户端。

    调用方显式给了 session 就完全照它走(测试打桩 / 复用外部会话);
    用户 cookie(bilibili 登录态)与 buvid **合并**成一个 Cookie 头 ——
    PlatformHTTP 的会话 cookie 会覆盖调用方传的 Cookie 头, 所以必须自己拼。
    """
    if session is not None:
        return PlatformHTTP(cookie, session)
    base = buvid_session()
    user_cookie = strict_string(cookie)
    if base is None:
        return PlatformHTTP(user_cookie)
    existing = strict_string(base.headers.get("Cookie"))
    merged = "; ".join(part for part in (existing, user_cookie) if part)
    return PlatformHTTP(merged, base)


def _record_status(**fields: Any) -> None:
    _status.record(**fields)


def status() -> dict[str, Any]:
    """返回最近一次 bilibili 请求的观测快照(未发生过请求时为空字典)。"""
    return _status.snapshot()


def display_name(name: str) -> str:
    """剥掉导出残留(`-studio_video_<数字>` 段与结尾 `.mp4`)。

    剥完为空时保留原名 —— 宁可展示丑名, 不可展示空名。
    """
    if not name:
        return name
    stripped = _STUDIO_SUFFIX_PATTERN.sub("", name.strip())
    stripped = stripped.strip(" -")
    return stripped if stripped else name


def clean_text(raw: Any) -> str:
    """剥高亮标签与 HTML 实体, 折叠空白。"""
    text = strict_string(raw)
    if not text:
        return ""
    text = _TAG_PATTERN.sub("", text)
    text = (
        text.replace("&quot;", '"')
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&#39;", "'")
    )
    return " ".join(text.split()).strip()


def _duration_seconds(raw: Any) -> int:
    """把 `5:17` / `1:02:03` 形式的时长转秒。解析不出返回 0。"""
    text = strict_string(raw)
    if not text:
        return 0
    parts = text.split(":")
    if not all(part.isdigit() for part in parts) or not parts:
        return 0
    total = 0
    for part in parts:
        total = total * 60 + int(part)
    return total


def _cover_url(raw: Any) -> str:
    cover = strict_string(raw)
    if not cover:
        return ""
    if cover.startswith("//"):
        return f"https:{cover}"
    return cover


# 音频档的优先级: 无损优先, 其次杜比, 最后有损。
#
# ★ 实测(2026-12-17, 同一首歌 BV1BZbSzZEGT/Hi-Res 投稿, 匿名 vs 生产登录态):
#   - `dash.audio[]` 的码率**两侧完全相同**(38/84/169 与 65/82/184 kbps),
#     字节级 ffprobe 也一致(aac/48kHz) —— 登录**不提升**有损档;
#   - `dash.flac` **只有登录态才有**, 且是真无损:
#     匿名 `flac: absent`, 登录态 codec=flac / 96000Hz / 24bit / 声明 3154kbps。
#   所以"登录后能不能拿到更高码率"的答案是: 只在无损档上, 有损档一律不变。
AUDIO_TIER_ORDER = ("flac", "dolby", "audio")

# 哪些档位算无损。实测只有 flac 档给真无损(96kHz/24bit);
# dolby 是杜比有损编码, 不算。
LOSSLESS_TIERS = frozenset({"flac"})


def _audio_node_url(node: Any) -> tuple[str, int]:
    """从 flac/dolby/audio 节点里取出直链与码率。

    这些节点的 `audio` 既可能是单个对象, 也可能是数组(实测 flac 是对象);
    两种都要认, 取不到返回 ("", 0)。
    """
    if not isinstance(node, dict):
        return "", 0
    audio = node.get("audio")
    items = audio if isinstance(audio, list) else [audio]
    best_url, best_bandwidth = "", 0
    for item in items:
        if not isinstance(item, dict):
            continue
        url = strict_string(item.get("baseUrl")) or strict_string(item.get("base_url"))
        if not url:
            continue
        bandwidth = strict_integer(item.get("bandwidth"))
        if bandwidth >= best_bandwidth:
            best_url, best_bandwidth = url, bandwidth
    return best_url, best_bandwidth


def _pick_audio(dash: Any) -> dict[str, Any]:
    """从 dash 里选**音质最高**的音频档: 无损 > 杜比 > 有损。

    ★ 不能只按带宽比大小: 实测登录态 flac 声明 3154kbps 而 audio 档只有 184kbps,
    按带宽比确实能选中它 —— 但**匿名时 flac 恒空**, 若实现里漏掉这一档就会
    静默退回有损, 用户看到的就是"登录了音质没变"。所以按档位优先级显式挑。

    返回 {url, bandwidth, tier, ext}; 一个都取不到返回 {}。
    """
    if not isinstance(dash, dict):
        return {}
    for tier in AUDIO_TIER_ORDER:
        node = dash.get(tier)
        if tier == "audio":
            # audio 是数组, 走独立分支取最高带宽档。
            candidates = node if isinstance(node, list) else []
            best_url, best_bandwidth = "", 0
            for item in candidates:
                if not isinstance(item, dict):
                    continue
                url = strict_string(item.get("baseUrl")) or strict_string(item.get("base_url"))
                if not url:
                    continue
                bandwidth = strict_integer(item.get("bandwidth"))
                if bandwidth >= best_bandwidth:
                    best_url, best_bandwidth = url, bandwidth
            if best_url:
                return {
                    "url": best_url,
                    "bandwidth": best_bandwidth,
                    "tier": tier,
                    "ext": "m4a" if tier == "audio" else _extension_for_tier(tier),
                }
            continue
        url, bandwidth = _audio_node_url(node)
        if url:
            return {
                "url": url,
                "bandwidth": bandwidth,
                "tier": tier,
                "ext": _extension_for_tier(tier),
            }
    return {}


def _extension_for_tier(tier: str) -> str:
    """各音频档对应的容器扩展名。

    flac 档实测容器是 mp4/m4a(ffprobe format_name=mov,mp4,m4a... codec=flac),
    所以扩展名仍报 m4a —— 报 flac 会让下载文件名与真实容器不符。
    """
    return "m4a"


def _episode_name(root_title: str, part: str) -> str:
    """分P 名与视频标题相同时只用标题, 否则拼成 `标题-分P`。

    与快照同一口径(快照也是这个拼法), 差别只在随后剥掉导出残留。
    """
    root = display_name(clean_text(root_title))
    episode = display_name(clean_text(part))
    # ★ 两侧都**先各自剥残留再比较**: 分P名常与视频标题指向同一首歌, 只是分P名
    #   带着导出尾巴(实测 `part` 是 `《蜂与你》纯享版-studio_video_<数字>.mp4`
    #   而 title 是 `《蜂与你》纯享版`)。拿原始值比会判成"两个名字", 拼出
    #   `标题-标题` 的重复形态 —— 而拼接发生在剥残留**之前**, 于是尾巴留在中间。
    if not episode or episode == root:
        return root
    return f"{root}-{episode}"


def response_code(payload: dict[str, Any]) -> int:
    """读响应的 `code`, **保留负号**。

    ★ 不能用 strict_integer: 它是 `max(0, int(value or 0))`, 会把 `-1200`
    (被降级过滤)与 `-404`(cid 不存在)统统 clamp 成 0 —— 于是"上游报错"被读成
    "成功", 静默返回空列表。bilibili 的错误码全是负数, 所以这里自己解析。
    """
    raw = payload.get("code")
    if isinstance(raw, bool):
        return int(raw)
    if isinstance(raw, int):
        return raw
    if isinstance(raw, float):
        return int(raw)
    if isinstance(raw, str):
        text = raw.strip()
        try:
            return int(text)
        except ValueError:
            return 0
    return 0


def _search_items(client: PlatformHTTP, keyword: str, limit: int) -> list[dict[str, Any]]:
    params = dict(SEARCH_PARAMS)
    params["keyword"] = keyword
    params["page_size"] = max(limit, 20)
    payload = client.get(f"{SEARCH_URL}?{urlencode(params)}", headers=BILIBILI_HEADERS)
    if not isinstance(payload, dict):
        raise ValueError("bilibili search response is not an object")
    code = response_code(payload)
    if code != 0:
        # 明确抛错而不是静默空: 空列表会被上层读成"这个关键词没货",
        # 播放链路上又变成 "provider returned no matching songs", 真实原因丢失。
        raise ValueError(f"bilibili search code={code} message={strict_string(payload.get('message'))}")
    data = payload.get("data")
    results = data.get("result") if isinstance(data, dict) else None
    if not isinstance(results, list):
        return []
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in results:
        if not isinstance(item, dict):
            continue
        bvid = strict_string(item.get("bvid"))
        if not bvid or bvid in seen:
            continue
        seen.add(bvid)
        items.append(item)
    return items[:limit]


def resolve_episodes(
    bvid: str,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> list[dict[str, Any]]:
    """取一首投稿的**全部分P**: view 拿 cid 列表 → 每个 cid 一次 playurl。

    返回 `[{cid, part, url, duration, ext, bitrate}, ...]`; 空列表表示一个分P都拿不到
    可用音频(由调用方把这首标 is_invalid)。

    ★ 为什么逐 P 而不是"取第一个能用的": 一首投稿可能有多个 P, 每个 P 是**独立曲目**
    (实测「起蜂了」那条投稿就是这种形态)。快照也是逐 P 出结果, 只是 id 用 cid;
    这里保持同一语义, 否则多 P 投稿只会出一首。
    """
    bvid = strict_string(bvid)
    if not bvid:
        return []
    client = search_client(cookie, session)
    try:
        view = client.get(f"{VIEW_URL}?{urlencode({'bvid': bvid})}", headers=BILIBILI_HEADERS)
    except Exception as error:
        LOGGER.warning("[bilibili] 取详情失败 bvid=%s: %s", bvid, error)
        return []
    view_data = view.get("data") if isinstance(view, dict) else None
    if not isinstance(view_data, dict):
        return []
    root_title = clean_text(view_data.get("title"))
    pages = view_data.get("pages")
    if not isinstance(pages, list):
        return []
    valid_pages = [
        page for page in pages
        if isinstance(page, dict) and strict_integer(page.get("cid")) > 0
    ]
    # ID 口径必须看投稿总页数而不是"本次成功解析出几个分 P": 某个分 P 的 playurl
    # 偶发失败时, 若按成功数判单/多 P, 其余分 P 的 ID 会在 bvid 与 bvid-cid 间漂移,
    # Go 侧精确 ID 匹配与收藏/服务器副本去重就会对不上。
    total_episodes = len(valid_pages)

    episodes: list[dict[str, Any]] = []
    for page in valid_pages:
        cid = strict_integer(page.get("cid"))
        part = clean_text(page.get("part"))
        try:
            play = client.get(
                f"{PLAYURL_URL}?{urlencode({'fnval': 16, 'bvid': bvid, 'cid': cid})}",
                headers={**BILIBILI_HEADERS, "Referer": f"https://www.bilibili.com/video/{bvid}"},
            )
        except Exception as error:
            LOGGER.warning("[bilibili] 取播放地址失败 bvid=%s cid=%s: %s", bvid, cid, error)
            continue
        play_data = play.get("data") if isinstance(play, dict) else None
        if not isinstance(play_data, dict):
            continue
        audio = _pick_audio(play_data.get("dash"))
        if not audio:
            continue
        duration_ms = strict_integer(play_data.get("timelength"))
        episodes.append({
            "cid": cid,
            "part": part,
            "url": audio["url"],
            "duration": duration_ms // 1000 if duration_ms > 0 else 0,
            "ext": audio.get("ext") or AUDIO_EXTENSION,
            "bitrate": audio["bandwidth"] // 1000,
            # 档位随音频一起带出来: 无损标记要靠它判(见 build_payload 的说明) ——
            # flac 档的**容器**是 m4a, 光看扩展名会把它判成有损。
            "tier": audio.get("tier") or "",
            "root_title": root_title,
            "episode_count": total_episodes,
        })
    return episodes


def resolve_play_url(
    bvid: str,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> dict[str, Any]:
    """取一首投稿的**首个**可用音频(单曲场景的便捷入口)。

    返回 {} 表示拿不到可用音频。多 P 投稿请用 resolve_episodes 逐 P 取。
    """
    episodes = resolve_episodes(bvid, cookie=cookie, session=session)
    if not episodes:
        return {}
    first = episodes[0]
    return {
        "url": first["url"],
        "duration": first["duration"],
        "ext": first["ext"],
        "bitrate": first["bitrate"],
    }


def build_payload(
    item: dict[str, Any],
    resolution: dict[str, Any],
    rank: int,
    *,
    root_title: str = "",
    part: str = "",
    episode_count: int = 1,
) -> dict[str, Any]:
    """与快照 song_to_payload 形状对齐的 payload(Go/前端按同一套字段消费)。

    ★ id 口径: 单 P 投稿用 bvid; 多 P 投稿用 `bvid-cid`(与快照的 identifier=cid
    同语义 —— 每个 P 是独立曲目)。不加后缀的话多 P 投稿的所有 P 会撞同一个 id,
    而 download_records 的唯一索引是 (user_id, rel_path)、收藏去重按 (collection,
    song_id, source), 同 id 会让第二个 P 被当成重复而丢掉。
    """
    resolution = resolution or {}
    bvid = strict_string(item.get("bvid"))
    download_url = strict_string(resolution.get("url"))
    cid = strict_integer(resolution.get("cid"))
    if episode_count > 1 and cid:
        song_id = f"{bvid}-{cid}"
    else:
        song_id = bvid
    name = _episode_name(root_title, part) or clean_text(item.get("title"))
    artist = clean_text(item.get("author"))
    duration = strict_integer(resolution.get("duration")) or _duration_seconds(item.get("duration"))
    extra: dict[str, str] = {
        "_rank": str(rank),
        "provider": "melodex-native",
        "provider_commit": PROVIDER_COMMIT,
        "provider_lookup": " ".join(part for part in (name, artist) if part),
    }
    ext = strict_string(resolution.get("ext")) or AUDIO_EXTENSION
    tier = strict_string(resolution.get("tier"))
    # ★ 无损判定必须看**档位**而不是扩展名: flac 档的容器实测是 m4a
    #   (ffprobe format_name=mov,mp4,m4a... codec=flac), 按扩展名判会漏标。
    #   这个标记决定"副本音质是否值得被在线无损替换"(stream_quality.go), 漏标
    #   会让早年的 128k 副本永久压过后来能取到的无损。
    if tier in LOSSLESS_TIERS or ext in {"flac", "wav", "alac", "ape", "wv", "tta", "dsf", "dff"}:
        extra["has_lossless"] = "1"
    return {
        "id": song_id,
        "name": name,
        "artist": artist,
        "album": bvid,
        "album_id": "",
        "duration": duration,
        "size": strict_integer(resolution.get("size")),
        "bitrate": strict_integer(resolution.get("bitrate")),
        "source": "bilibili",
        "url": download_url,
        "ext": ext,
        "cover": _cover_url(item.get("pic")),
        "link": f"https://www.bilibili.com/video/{bvid}" if bvid else "",
        "extra": extra,
        # 与快照口径一致: 拿不到地址就是不可播(前端验活会隐藏)。
        "is_invalid": not bool(download_url),
        "is_vip": False,
    }


def _pages_of(item: dict[str, Any]) -> list[dict[str, Any]]:
    """搜索结果通常不带 pages(要另打 view); 带了就直接用。"""
    pages = item.get("pages")
    return [page for page in pages if isinstance(page, dict)] if isinstance(pages, list) else []


def title_of(item: dict[str, Any]) -> str:
    """搜索条目的标题(剥高亮标签)。"""
    return clean_text(item.get("title"))


def _primary_page(item: dict[str, Any]) -> tuple[str, str]:
    """取"主标题 + 首个分P名"。搜索响应没有分P信息时返回 (标题, "")。"""
    title = title_of(item)
    for page in _pages_of(item):
        part = clean_text(page.get("part"))
        if part:
            return title, part
    return title, ""


def search(
    keyword: str,
    limit: int = 20,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> list[dict[str, Any]]:
    """原生搜歌: 搜索 1 次 + 每首取址 1 次(并发), 不做逐档探活。"""
    keyword = strict_string(keyword)
    limit = min(max(strict_integer(limit) or 20, 1), 100)
    if not keyword:
        return []
    client = search_client(cookie, session)
    try:
        items = _search_items(client, keyword, limit)
    except Exception as error:
        LOGGER.warning("[bilibili] 搜索失败 keyword=%r: %s", keyword, error)
        _record_status(keyword=keyword, candidates=0, playable=0, empty_reason="search_error")
        raise
    if not items:
        LOGGER.info("[bilibili] 原生搜歌无命中 keyword=%r", keyword)
        _record_status(keyword=keyword, candidates=0, playable=0, empty_reason="no_match")
        return []

    def resolve(index_and_item: tuple[int, dict[str, Any]]) -> list[dict[str, Any]]:
        rank, item = index_and_item
        bvid = strict_string(item.get("bvid"))
        episodes = resolve_episodes(bvid, cookie=cookie, session=session)
        if not episodes:
            # 一个分P都取不到: 仍交出一条 is_invalid 记录(前端验活会隐藏它,
            # 而"搜到了但都不可播"与"这个源没返回"是两件不同的事)。
            title, part = _primary_page(item)
            return [build_payload(item, {}, rank, root_title=title, part=part)]
        # 多 P 投稿逐 P 出结果; 单 P 就是一条。
        return [
            build_payload(
                item,
                episode,
                rank,
                root_title=episode.get("root_title") or title_of(item),
                part=episode.get("part", ""),
                episode_count=strict_integer(episode.get("episode_count")) or len(episodes),
            )
            for episode in episodes
        ]

    workers = min(6, max(1, len(items)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        songs = [song for batch in pool.map(resolve, enumerate(items)) for song in batch]

    playable = sum(1 for song in songs if not song.get("is_invalid"))
    _record_status(
        keyword=keyword,
        candidates=len(songs),
        playable=playable,
        empty_reason="" if playable else "unresolvable",
    )
    LOGGER.info(
        "[bilibili] 原生搜歌 keyword=%r: %d 首(可播 %d)", keyword, len(songs), playable
    )
    return songs