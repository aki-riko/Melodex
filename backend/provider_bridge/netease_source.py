"""网易歌词片段搜索(原生实现)。

为什么需要它: Melodex 的「按歌词片段搜歌」在 Go 侧走 `search_type=7`, 但真正把它当
**歌词检索**做的只有 QQ; 其余源(网易/酷我/咪咕)只是把关键词当歌名搜, 搜歌词会得到一堆
同名垃圾。而 QQ 会员凭证一失效, 这条功能对用户就等于不可用 —— 所以给网易补一条真实链路。

网易有一条**匿名可用**的歌词检索接口(实测):
    POST https://music.163.com/api/search/get/web   s=<片段>&type=1006
实测: 搜「都 是勇敢的」→ 第 1 名就是 孤勇者/陈奕迅 **原唱**;
      而 type=1(歌名搜索)返回的是「我们都是勇敢的 伴奏」这类同名垃圾。

播放地址沿用快照的 eapi 取地址方式(端点/参数/加密都取自
musicdl/modules/sources/netease.py:173-181 与 musicdl/modules/utils/neteaseutils.py,
只 import 不改动快照):
    POST https://interface3.music.163.com/eapi/song/enhance/player/url/v1
    data={'params': EapiCryptoUtils.encryptparams(url=..., payload={...})}
实测(关键, 省掉快照那样的 8 档阶梯): 请求某一档位时, 接口直接返回**实际**给到的档位
(如请求 hires 却给 level=exhigh + 320k mp3 + 真实 size), 所以常规情况每首歌只打一次
地址请求。档位由 MELODEX_NETEASE_REQUEST_LEVEL 配置(默认 hires); 只有返回 url 为空
(账号等级不够 / 该曲没有这一档)才按 lossless → exhigh 回退, 每首最多 3 次 —— 快照那套
jymaster/dolby/sky/jyeffect/hires/lossless/exhigh/standard 全阶梯逐档重试是 131.7s 的根因,
见 musicdl/modules/utils/neteaseutils.py:22(只引用, 不修改快照)。

付费曲(fee=1)匿名拿不到地址, 必须有管理员保存的网易 cookie —— 与快照行为一致:
没取到地址的候选标记 is_invalid, 前端验活会自动隐藏它们。
"""

from __future__ import annotations

from .status_recorder import StatusRecorder

from .collection_common import strict_string, strict_integer

import json
import logging
import os
import random
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import requests

from provider_bridge.platform_http import PlatformHTTP


LOGGER = logging.getLogger(__name__)


class NeteaseRateLimited(RuntimeError):
    """网易搜索接口限流(上游用 code=405 表达, 而非 HTTP 状态码)。"""


# 限流熔断(2026-11 新增)。
#
# 背景: 上游一旦回 405, 继续打只会把窗口期越拖越长。真实事故里前端 MSE 管线对同一块
# 重试 6 次(1+2+4+5+5s), Go 侧每次都是一次**独立的**搜索 → 20 多秒内又追加 6 次请求,
# 而那时上游本来只需要安静一会儿。
#
# 所以命中限流后开一个冷却窗, 窗内的请求**直接抛 NeteaseRateLimited 而不打上游**。
# 对外语义完全不变(仍然是"被限流"), 只是不再雪上加霜。
RATE_LIMIT_COOLDOWN_ENV = "MELODEX_NETEASE_RATE_LIMIT_COOLDOWN"
DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 60.0

_cooldown_lock = threading.Lock()
_cooldown_until = 0.0


def rate_limit_cooldown_seconds() -> float:
    """冷却窗长度(秒); 空值/非法值回退默认 60s, 0 表示关闭熔断。"""
    raw = os.environ.get(RATE_LIMIT_COOLDOWN_ENV, "").strip()
    if not raw:
        return DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS
    return max(0.0, value)


def _trip_rate_limit_cooldown() -> None:
    global _cooldown_until
    seconds = rate_limit_cooldown_seconds()
    if seconds <= 0:
        return
    with _cooldown_lock:
        _cooldown_until = max(_cooldown_until, time.time() + seconds)


def _remaining_cooldown() -> float:
    with _cooldown_lock:
        return max(0.0, _cooldown_until - time.time())


def reset_rate_limit_cooldown() -> None:
    """清空冷却窗(供测试与巡检脚本使用)。"""
    global _cooldown_until
    with _cooldown_lock:
        _cooldown_until = 0.0


def _assert_not_cooling_down(keyword: str) -> None:
    """冷却期内直接抛错, 不再打上游。

    注意这里**必须**抛 NeteaseRateLimited 而不是返回空列表: 返回空会让调用方以为
    "这个关键词没货", 又把真实原因(限流)丢掉。
    """
    remaining = _remaining_cooldown()
    if remaining <= 0:
        return
    raise NeteaseRateLimited(
        f"网易搜索被限流: 冷却中, 还需等待 {remaining:.0f} 秒"
    )


# 最近一次网易搜索的观测快照, 供 /health 暴露。限流和"真的没有这首歌"在日志里
# 长得完全不一样, 但都需要能在不进容器翻日志的情况下被巡检看到。
#
# 用公共的 StatusRecorder(见 status_recorder.py):锁与数据封在一起,
# 不会被"只改了其中一个全局量"的改动拆散。
#
# rate_limited 通过 reset_each_record 表达"每次请求都显式重写"的语义 ——
# 只 update 不重置的话, 一旦撞过一次 405 就会永久显示 rate_limited=True,
# 后面明明搜成功 /health 还在报限流, 巡检会被这条假信号带偏。
_status = StatusRecorder(reset_each_record={"rate_limited": False})


def _record_status(**fields: Any) -> None:
    _status.record(**fields)


def status() -> dict[str, Any]:
    """返回最近一次网易搜索/取地址的观测快照(未发生过请求时为空字典)。"""
    snapshot = _status.snapshot()
    # 冷却窗是"现在还能不能搜"的实时状态, 与最近一次请求结果分开暴露:
    # 巡检时先看这里, 就不必去翻日志确认该等多久。
    remaining = _remaining_cooldown()
    if remaining > 0:
        snapshot["rate_limit_cooldown_remaining_seconds"] = round(remaining, 1)
    return snapshot


# 搜索接口: 必须用 cloudsearch(pc)。旧的 /api/search/get/web 已对**几乎所有调用方**
# 限流: 2026-10 实测连续请求无论带不带 cookie 都只回
#     {"code":405,"msg":"操作频繁，请稍候再试"}
# 上游不再返回 result.songs, 于是 search_songs 拿不到任何候选 → 播放时按歌名回查
# 必然 "provider returned no matching songs" → /music/playback_segment 502 →
# 前端 MSE 管线 6 次重试后报「连续播放缓冲异常」。cloudsearch 同一时刻 `code=200`
# 且 20/20 可取到播放地址(带 cookie 时含付费曲), 是本源唯一还能用的搜索入口。
#
# 历史: 这里原先还带 type=1006 的歌词检索(旧端点同一路径只换 type)。cloudsearch
# 也支持 type=1006 且返回形状一致(见 lyric_matches), 所以两个入口统一换过去。
SEARCH_URL = "https://music.163.com/api/cloudsearch/pc"
SONG_LYRIC_URL = "https://music.163.com/api/song/lyric/v1"
LYRIC_SEARCH_TYPE = 1006
SONG_SEARCH_TYPE = 1
# 上游限流时返回的 code(405=操作频繁); 用来把"被限流"和"真的没这首歌"区分开。
RATE_LIMIT_CODE = 405
SONG_DETAIL_URL = "https://music.163.com/api/song/detail"
EAPI_URL = "https://interface3.music.163.com/eapi/song/enhance/player/url/v1"
NETEASE_HEADERS = {"Referer": "https://music.163.com/"}

# 网易音质阶梯, 与快照 musicdl/modules/utils/neteaseutils.py:22 完全一致(仅引用, 不改动快照)。
# 索引越大音质越低: jymaster > dolby > sky > jyeffect > hires > lossless > exhigh > standard。
NETEASE_QUALITY_LADDER = (
    "jymaster", "dolby", "sky", "jyeffect", "hires", "lossless", "exhigh", "standard",
)
# 默认请求档位。历史问题: 这里曾固定 "lossless"(只是第 6 档), 于是网易超级会员的 Hi-Res
# FLAC 永远拿不到 —— 播放链路的上限被硬卡在 CD 无损。默认改成 hires, 实际档位由接口返回。
DEFAULT_REQUEST_LEVEL = "hires"
# 请求档位环境变量(空/非法值一律回退 DEFAULT_REQUEST_LEVEL)。
REQUEST_LEVEL_ENV = "MELODEX_NETEASE_REQUEST_LEVEL"
# 回退链: 配置档位拿不到 url 时才依次降级(任一拿到 url 立即停止), 每首歌最多 3 次请求。
# 绝不像快照那样把 8 档全试一遍 —— 那是 limit=20 实测 131.7s 的根因。
FALLBACK_REQUEST_LEVELS = ("lossless", "exhigh")
# eapi 要求的固定设备 cookie(取自快照 netease.py:178)。
EAPI_DEVICE_COOKIES = {"os": "pc", "appver": "", "osver": "", "deviceId": "pyncm!"}


def request_level() -> str:
    """当前请求档位: MELODEX_NETEASE_REQUEST_LEVEL, 默认 hires; 空值/非法值回退默认。"""
    raw = os.environ.get(REQUEST_LEVEL_ENV, "").strip().lower()
    if raw in NETEASE_QUALITY_LADDER:
        return raw
    return DEFAULT_REQUEST_LEVEL


def request_levels() -> list[str]:
    """实际请求序列: 配置档位 + 其下方的回退档位(高到低, 去重)。

    配置 exhigh(第 7 档)时序列只有 ["exhigh"], 不会"回退"到更高的 lossless;
    配置 hires 时是 ["hires", "lossless", "exhigh"], 最多 3 次。
    """
    primary = request_level()
    primary_rank = NETEASE_QUALITY_LADDER.index(primary)
    levels = [primary]
    for level in FALLBACK_REQUEST_LEVELS:
        if (
            level in NETEASE_QUALITY_LADDER
            and NETEASE_QUALITY_LADDER.index(level) > primary_rank
            and level not in levels
        ):
            levels.append(level)
    return levels


PROVIDER_COMMIT = "b4cecd9d450ede6f5c8d4df08763668256dfee58"
LOSSLESS_EXTENSIONS = {"flac", "wav", "alac", "ape", "wv", "tta", "dsf", "dff"}

# originCoverType 的"原唱"取值。官方文档(网易云对外数据接口 origin-data/api-interface):
#   0 = 未知, 1 = 原唱, 2 = 翻唱。
# 实测 cloudsearch(pc) 与 song/detail 都会带这个字段(2026-12 本地直连确认)。
ORIGIN_COVER_TYPE_ORIGINAL = 1


def _eapi_params(song_id: str, level: str | None = None) -> str:
    """用快照的 EapiCryptoUtils 加密参数(快照只被 import, 不修改)。"""
    from musicdl.modules.utils.neteaseutils import EapiCryptoUtils

    payload = {
        "ids": [song_id],
        "level": level or request_level(),
        "encodeType": "flac",
        "header": json.dumps({
            "os": "pc",
            "appver": "",
            "osver": "",
            "deviceId": "pyncm!",
            "requestId": str(random.randrange(20000000, 30000000)),
        }),
    }
    return EapiCryptoUtils.encryptparams(url=EAPI_URL, payload=payload)


def _shared_session(session: Any | None) -> Any:
    """一次搜索内共享的 requests.Session(2026-11 全库扫描修正)。

    ★ 为什么需要:原来 session 一路都是 None:
        search_by_lyric → _payloads_for(6 线程池) → resolve_play_url(session=None)
        → PlatformHTTP("", None) → self.session = requests.Session()  ← **每首歌一个**

      于是 20 首候选 = 20 个独立连接池,每首都重新 TCP+TLS 握手。sidecar 本身是
      ThreadingHTTPServer,多请求叠加时对上游就是「N 首 × M 并发」条新连接 ——
      这与本项目"绝不提高上游并发"的纪律(见 chorus_lookup.py 的注释)方向相反,
      也容易被上游判定为异常流量。

    ★ 线程安全边界:requests.Session **不保证线程安全**。这里能共享是因为
      并发路径上的用法是只读的 —— 各线程只发 GET、cookie 走显式 Cookie 头
      (见 platform_http.py 的调用方优先规则),_eapi_params 也不改 session 状态。
      若将来要在并发路径里改 session(cookie jar / 认证头),必须改成每线程一个。
    """
    return session if session is not None else requests.Session()


def _cookies_for(cookie: str) -> str:
    """设备 cookie(eapi 需要) + 管理员保存的账号 cookie 合成一个 Cookie 头。

    历史上这里必须在调用侧预先拼好整条 Cookie,因为 PlatformHTTP.request()
    会无条件用会话 cookie 覆盖调用方传进来的 Cookie 头(那时 platform_http.py
    是 `request_headers["Cookie"] = self.cookie`,写在 headers.update() 之后),
    设备 cookie 就丢了。

    ★ 2026-11 全库扫描已修掉那个根因:现在 PlatformHTTP 是"调用方显式给的
      Cookie 头优先",只有调用方没给时才补会话 cookie。所以**这个拼装仍然是
      对的、也仍然推荐** —— 因为 eapi 需要"设备 cookie + 账号 cookie"合并成
      一条,而同一 cookie 名出现两次时服务端取哪个是未定义行为,让调用方
      自己拼成确定的一条更可靠。区别在于:以后新写的调用方**不再需要绕开**
      PlatformHTTP 也能安全地传自己的 Cookie 了。
    """
    cookies = dict(EAPI_DEVICE_COOKIES)
    for part in (cookie or "").split(";"):
        name, separator, value = part.partition("=")
        if separator and name.strip():
            cookies[name.strip()] = value.strip()
    return "; ".join(f"{name}={value}" for name, value in cookies.items())


def cookies_for(cookie: str = "") -> str:
    """公开别名: 设备 cookie + 账号 cookie 合并成一条 Cookie 头。

    歌单/专辑详情(platforms/netease.py)与歌曲详情同样需要设备 cookie —— 生产实测
    同一出口 IP 下, `/api/album` 不带它会连续回 code=-462(风控验证页), 表现为
    「专辑是空的」。合并规则只保留这一份实现, 不在适配器里另抄。
    """
    return _cookies_for(cookie)


def _is_original_cover_type(value: Any) -> bool:
    """originCoverType 是否明确表示"原唱"。

    只认 1(官方文档: 0=未知 / 1=原唱 / 2=翻唱)。0 与 2 一律 False ——
    原则是"宁可漏标, 不可错标": 一个写错的「原唱」徽章比没有徽章糟得多。
    """
    return strict_integer(value) == ORIGIN_COVER_TYPE_ORIGINAL


def _artists(raw: dict[str, Any]) -> str:
    names = [
        strict_string(artist.get("name"))
        for artist in (raw.get("artists") or raw.get("ar") or [])
        if isinstance(artist, dict) and strict_string(artist.get("name"))
    ]
    return ", ".join(names)


def _album(raw: dict[str, Any]) -> dict[str, Any]:
    album = raw.get("album") or raw.get("al") or {}
    return album if isinstance(album, dict) else {}


def lyric_matches(client: PlatformHTTP, keyword: str, limit: int) -> list[dict[str, Any]]:
    """歌词片段检索; 失败时抛异常由调用方决定降级。"""
    return _search(client, keyword, limit, LYRIC_SEARCH_TYPE)


def song_matches(client: PlatformHTTP, keyword: str, limit: int) -> list[dict[str, Any]]:
    """普通搜歌(type=1)。"""
    return _search(client, keyword, limit, SONG_SEARCH_TYPE)


def fetch_lyric(song_id: str, *, cookie: str = "", session: Any | None = None) -> str:
    """按网易歌曲 ID 取行级 LRC。

    原生搜歌为了保持低延迟不会给每个候选额外请求歌词；播放页按需取歌词时
    再走这条接口，避免把“搜索结果没有 lyric”误当成“歌曲没有歌词”。
    """
    song_id = strict_string(song_id)
    if not song_id.isdigit():
        return ""
    client = PlatformHTTP(cookie, session)
    try:
        payload = client.post_form(
            SONG_LYRIC_URL,
            {
                "id": song_id,
                "cp": "false",
                "lv": 0,
                "kv": 0,
                "tv": 0,
                "rv": 0,
                "yv": 0,
                "ytv": 0,
                "yrv": 0,
            },
            headers=NETEASE_HEADERS,
        )
    except Exception as error:
        LOGGER.warning("[netease] 按 ID 取歌词失败 id=%s: %s", song_id, error)
        return ""
    node = payload.get("lrc") if isinstance(payload, dict) else None
    lyric = strict_string(node.get("lyric")) if isinstance(node, dict) else ""
    return lyric


def _search(client: PlatformHTTP, keyword: str, limit: int, search_type: int) -> list[dict[str, Any]]:
    _assert_not_cooling_down(keyword)
    payload = client.post_form(
        SEARCH_URL,
        {"s": keyword, "type": search_type, "limit": limit, "offset": 0},
        headers=NETEASE_HEADERS,
    )
    if isinstance(payload, dict) and strict_integer(payload.get("code")) == RATE_LIMIT_CODE:
        # 上游把"限流"也塞进 200 响应里(旧端点尤其如此)。这里必须显式抛出去:
        # 静默返回 [] 会和"真的没这首歌"混成一个日志, 让人误判成搜索/匹配逻辑坏了。
        # 同时开启冷却窗, 阻止紧接着的重试继续消耗上游配额。
        _trip_rate_limit_cooldown()
        raise NeteaseRateLimited(
            f"网易搜索被限流: {strict_string(payload.get('msg')) or '操作频繁'}"
        )
    songs = (payload.get("result") or {}).get("songs") if isinstance(payload, dict) else None
    if not isinstance(songs, list):
        return []
    return [song for song in songs if isinstance(song, dict) and strict_integer(song.get("id"))]


def song_details(client: PlatformHTTP, song_ids: list[str]) -> dict[str, dict[str, Any]]:
    """批量取详情(封面/时长); 拿不到就当没有, 不影响主流程。"""
    if not song_ids:
        return {}
    # 实测可用的形式是整数数组(ids=[1901371647, 569153583]); 数字串已过 isdigit 校验,
    # 转换后既不会引入注入面, 也与实测请求完全一致。
    numeric_ids = [int(sid) for sid in song_ids if sid.isdigit()]
    if not numeric_ids:
        return {}
    url = SONG_DETAIL_URL + "?ids=" + json.dumps(numeric_ids)
    try:
        payload = client.get(
            url,
            headers={**NETEASE_HEADERS, "Cookie": _cookies_for(getattr(client, "cookie", ""))},
        )
    except Exception as error:
        LOGGER.warning("[netease] 歌词搜索取详情失败: %s", error)
        return {}
    songs = payload.get("songs") if isinstance(payload, dict) else None
    if not isinstance(songs, list):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for song in songs:
        if isinstance(song, dict) and strict_string(song.get("id")):
            out[strict_string(song.get("id"))] = song
    return out


def _request_url(client: PlatformHTTP, params: str, cookie: str) -> dict[str, Any]:
    """用已加密的 eapi params 请求一次地址; 无 url/空 data 一律返回 {}。"""
    payload = client.post_form(
        EAPI_URL, {"params": params}, headers={**NETEASE_HEADERS, "Cookie": _cookies_for(cookie)}
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    item = data[0] if isinstance(data, list) and data and isinstance(data[0], dict) else None
    if not item or not strict_string(item.get("url")):
        return {}
    return item


def resolve_play_url(song_id: str, cookie: str, session: Any | None = None) -> dict[str, Any]:
    """取播放地址; 返回 {} 表示这个账号/凭证拿不到(付费曲匿名必然拿不到)。

    档位策略(修复"超会只有 CD 无损"的封顶):
      1. 先用配置档位(MELODEX_NETEASE_REQUEST_LEVEL, 默认 hires)请求 —— 接口会返回
         **实际**给到的档位, 超会账号一次就能拿到 Hi-Res FLAC, 常规路径仍旧只 1 次请求。
      2. 只有 url 为空(账号等级不够/该曲没这档)才按 lossless → exhigh 依次回退,
         任一拿到 url 立即停止, 每首最多 3 次 —— 不做快照那种 8 档全阶梯(131.7s 的根因)。
      3. 回退成功打一条 INFO 日志(配置档位 → 最终档位), 便于巡检"到底封在哪一档"。
         传输异常不触发回退(避免一次上游故障被放大成三次请求), 与改动前一样直接返回 {}。
    """
    song_id = strict_string(song_id)
    if not song_id:
        return {}
    levels = request_levels()
    client = PlatformHTTP("", session)
    for index, level in enumerate(levels):
        try:
            params = _eapi_params(song_id, level)
        except Exception as error:  # 加密失败(如未安装快照依赖)对所有档位相同, 直接放弃
            LOGGER.warning("[netease] eapi 参数加密失败 id=%s level=%s: %s", song_id, level, error)
            return {}
        try:
            item = _request_url(client, params, cookie)
        except Exception as error:
            # 传输/上游异常不是"这一档没货", 换档位重试只会把一次故障放大成三次请求+三条日志,
            # 行为与改动前保持一致(直接返回 {}); 回退链只针对"接口正常返回但 url 为空"。
            LOGGER.warning("[netease] 歌词搜索取地址失败 id=%s level=%s: %s", song_id, level, error)
            return {}
        if item:
            if index:
                LOGGER.info(
                    "[netease] 音质回退 id=%s: %s 无地址 → 最终档位 %s(实际返回 %s)",
                    song_id, levels[0], level, strict_string(item.get("level")) or level,
                )
            return item
    return {}


def _extension(url: str, level: dict[str, Any]) -> str:
    path = urllib.parse.urlparse(url).path
    suffix = path.rsplit(".", 1)[-1].lower() if "." in path else ""
    if suffix and len(suffix) <= 5 and suffix.isalnum():
        return suffix
    return strict_string(level.get("type")).lower()


def resolve_by_id(song_id: str, cookie: str = "", session: Any | None = None) -> dict[str, Any]:
    """按数字歌曲 id 直接取播放地址, **不经过搜索**。

    播放/下载链路对歌单、专辑里的歌是按 ID 取址的: 这些歌在进入页面时就已经知道 id,
    再拿「歌名 歌手」搜一遍纯属浪费; 批量下载十几首时那串搜索会在几秒内打完,
    直接把网易打成 code=405 全域限流(历史事故见 resolveProviderSong 注释)。

    返回 `{}` 表示这条路径拿不到地址(付费曲匿名、上游抖动等), 调用方回退原有搜索路径。
    """
    song_id = strict_string(song_id)
    if not song_id or not song_id.isdigit():
        # 网易歌曲 id 是纯数字; 非数字不可能是本源的 id, 不白打上游。
        return {}
    resolution = resolve_play_url(song_id, cookie, session)
    if not resolution:
        return {}
    url = strict_string(resolution.get("url"))
    if not url:
        return {}
    return {
        "url": url,
        "ext": _extension(url, resolution),
        "level": strict_string(resolution.get("level")),
    }


def build_payload(
    raw: dict[str, Any],
    detail: dict[str, Any] | None,
    resolution: dict[str, Any] | None,
    rank: int,
) -> dict[str, Any]:
    """与快照 song_to_payload 形状对齐的 payload(前端/Go 侧按同一套字段消费)。"""
    resolution = resolution or {}
    detail = detail or {}
    song_id = strict_string(raw.get("id"))
    url = strict_string(resolution.get("url"))
    ext = _extension(url, resolution) if url else ""
    # 搜索结果里的 album 只有 id/name(没有 picUrl), 封面要取详情那份。
    album = _album(raw)
    detail_album = _album(detail)
    cover = strict_string(album.get("picUrl")) or strict_string(detail_album.get("picUrl"))
    album_name = strict_string(album.get("name")) or strict_string(detail_album.get("name"))
    extra: dict[str, str] = {
        "_rank": str(rank),
        "provider": "charles-musicdl",
        "provider_commit": PROVIDER_COMMIT,
    }
    # 原唱标记: 网易自己在响应里带 originCoverType, 枚举含义有官方文档
    # (sublicense-doc/open-doc/origin-data/api-interface):
    #   0 = 未知, 1 = 原唱, 2 = 翻唱。
    # 只把"确定是原唱"写成 is_original=1; 其余一律不写 —— 前端按"有才显示"处理,
    # 于是未知/翻唱都不会出现徽章, 不会把不确定的东西说成确定。
    if _is_original_cover_type(raw.get("originCoverType")):
        extra["is_original"] = "1"
    if ext in LOSSLESS_EXTENSIONS:
        extra["has_lossless"] = "1"
    # 时长口径: 旧搜索接口用 `duration`, cloudsearch(pc) 用 `dt`, 详情接口又回到
    # `duration` —— 三者都是毫秒。按序取第一个非零值, 否则详情请求失败时时长会丢。
    duration_ms = (
        strict_integer(raw.get("duration"))
        or strict_integer(raw.get("dt"))
        or strict_integer(detail.get("duration"))
        or strict_integer(detail.get("dt"))
    )
    return {
        "id": song_id,
        "name": strict_string(raw.get("name")),
        "artist": _artists(raw),
        "album": album_name,
        "album_id": "",
        "duration": strict_integer(duration_ms / 1000),
        "size": strict_integer(resolution.get("size")),
        "bitrate": strict_integer(resolution.get("br")) // 1000,
        "source": "netease",
        "url": url,
        "ext": ext,
        "cover": cover,
        "link": "",
        "extra": extra,
        "is_invalid": not url,
        "is_vip": False,
    }


def _payloads_for(
    client: PlatformHTTP,
    matches: list[dict[str, Any]],
    cookie: str,
    session: Any | None,
) -> list[dict[str, Any]]:
    song_ids = [strict_string(song.get("id")) for song in matches]
    details = song_details(client, song_ids)
    with ThreadPoolExecutor(max_workers=min(6, len(song_ids))) as pool:
        resolutions = list(pool.map(lambda sid: resolve_play_url(sid, cookie, session), song_ids))
    return [
        build_payload(raw, details.get(strict_string(raw.get("id"))), resolution, rank)
        for rank, (raw, resolution) in enumerate(zip(matches, resolutions))
    ]


def playable_ratio(payloads: list[dict[str, Any]]) -> float:
    """可播比例; 凭证失效时网易付费曲会整片拿不到地址, 用它决定要不要退回快照实现。"""
    if not payloads:
        return 0.0
    return sum(1 for item in payloads if not item["is_invalid"]) / len(payloads)


def search_by_lyric(
    keyword: str,
    limit: int = 20,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> list[dict[str, Any]]:
    """按歌词片段搜歌, 返回与普通搜索同形状的 payload 列表。"""
    keyword = strict_string(keyword)
    limit = min(max(strict_integer(limit) or 20, 1), 100)
    if not keyword:
        return []
    session = _shared_session(session)
    client = PlatformHTTP(cookie, session)
    matches = lyric_matches(client, keyword, limit)[:limit]
    if not matches:
        LOGGER.info("[netease] 歌词片段检索无命中 keyword=%r", keyword)
        _record_status(keyword=keyword, mode="lyric", candidates=0, playable=0, empty_reason="no_match")
        return []
    payloads = _payloads_for(client, matches, cookie, session)
    playable = sum(1 for item in payloads if not item["is_invalid"])
    LOGGER.info(
        "[netease] 歌词片段检索命中 %d 首, 取到地址 %d 首 keyword=%r",
        len(payloads), playable, keyword,
    )
    _record_status(
        keyword=keyword, mode="lyric", candidates=len(payloads),
        playable=playable, empty_reason="",
    )
    return payloads


def native_search_enabled() -> bool:
    """原生搜歌开关(MELODEX_NETEASE_NATIVE_SEARCH=0 可退回快照实现)。"""
    raw = os.environ.get("MELODEX_NETEASE_NATIVE_SEARCH", "").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def search_songs(
    keyword: str,
    limit: int = 20,
    *,
    cookie: str = "",
    session: Any | None = None,
) -> list[dict[str, Any]]:
    """原生普通搜歌。

    为什么需要它: 快照的 netease 客户端每首歌都要跑 8 档音质阶梯 + 探测下载地址,
    实测 limit=20 要 **131.7s**(而 QQ 只要 1.7s) —— 超过 app 侧扇出预算就被整源丢掉,
    用户既等得久又拿不到网易结果。本实现常规路径每首只打 **一次** eapi 地址请求(实测接口
    会直接返回实际档位, 不需要逐档重试; 仅 url 为空时最多再回退 2 档), 配上并发后整体 ~2s。

    限流(NeteaseRateLimited)必须向上抛而不是吞成空列表: 播放时按歌名回查走的是
    同一条路径, 吞掉之后 Go 侧只会看到 "no matching songs", 表现成"这首歌没货",
    真实原因(被上游限流)就彻底丢了。
    """
    keyword = strict_string(keyword)
    limit = min(max(strict_integer(limit) or 20, 1), 100)
    if not keyword:
        return []
    session = _shared_session(session)
    client = PlatformHTTP(cookie, session)
    try:
        matches = song_matches(client, keyword, limit)[:limit]
    except NeteaseRateLimited as error:
        LOGGER.warning("[netease] 原生搜歌被限流 keyword=%r: %s", keyword, error)
        _record_status(keyword=keyword, mode="song", candidates=0, playable=0,
                       rate_limited=True, empty_reason="rate_limited")
        raise
    if not matches:
        LOGGER.info("[netease] 原生搜歌无命中 keyword=%r", keyword)
        _record_status(keyword=keyword, mode="song", candidates=0, playable=0, empty_reason="no_match")
        return []
    payloads = _payloads_for(client, matches, cookie, session)
    playable = sum(1 for item in payloads if not item["is_invalid"])
    LOGGER.info(
        "[netease] 原生搜歌命中 %d 首, 取到地址 %d 首 keyword=%r",
        len(payloads), playable, keyword,
    )
    _record_status(
        keyword=keyword, mode="song", candidates=len(payloads), playable=playable,
        rate_limited=False, empty_reason="",
    )
    return payloads


__all__ = [
    "DEFAULT_REQUEST_LEVEL",
    "FALLBACK_REQUEST_LEVELS",
    "NETEASE_QUALITY_LADDER",
    "NeteaseRateLimited",
    "RATE_LIMIT_COOLDOWN_ENV",
    "REQUEST_LEVEL_ENV",
    "build_payload",
    "cookies_for",
    "fetch_lyric",
    "lyric_matches",
    "native_search_enabled",
    "playable_ratio",
    "rate_limit_cooldown_seconds",
    "request_level",
    "request_levels",
    "reset_rate_limit_cooldown",
    "resolve_by_id",
    "resolve_play_url",
    "search_by_lyric",
    "search_songs",
    "song_details",
    "song_matches",
    "status",
]
