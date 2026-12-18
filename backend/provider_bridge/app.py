"""JSON mapping layer around the pinned CharlesPikachu/musicdl providers."""

from __future__ import annotations

from .collection_common import strict_string, strict_integer

import json
import logging
import re
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable

from provider_bridge import (
    bilibili_source,
    fma_source,
    internetarchive_source,
    kugou_lyric,
    kuwo_source,
    netease_chorus,
    netease_lyric,
    netease_source,
    qq_source,
    soda_source,
)


LOGGER = logging.getLogger(__name__)

# 与 Go 侧 core.providerSearchTypeLyric 对应: 按歌词片段检索。
LYRIC_SEARCH_TYPE = 7

# 酷狗 isoriginal 的"原唱"取值(实测 2026-12 直连 mobilecdn: 晴天/周杰伦=1,
# 童声版/翻唱/Live/改编=0)。0 里也包含原唱本人的 Live/伴奏版本, 因此只认 1。
KUGOU_IS_ORIGINAL = 1

# 已知的"上游自己变了"的源:失败原因写清楚, 免得只留一句 'NoneType' 让人去猜。
SOURCE_FAILURE_HINTS = {
    "apple": (
        "Apple 的 JWT 头已由 {\"alg\":...}(eyJh 开头) 变成 {\"typ\":\"JWT\",\"alg\":...}(eyJ0 开头), "
        "快照写死的 (?=eyJh) 匹配不到 → token_match=None → 这里报 AttributeError; "
        "该源已从默认搜索源摘除(另实测: 没有 media-user-token 时下载地址只有 AudioPrev 试听片段, "
        "要恢复需先有 Apple 会员登录态)"
    ),
}


SOURCE_CLASSES = {
    "apple": "AppleMusicClient",
    "bilibili": "BilibiliMusicClient",
    "fivesing": "FiveSingMusicClient",
    "jamendo": "JamendoMusicClient",
    "joox": "JooxMusicClient",
    "kugou": "KugouMusicClient",
    "kuwo": "KuwoMusicClient",
    "migu": "MiguMusicClient",
    "netease": "NeteaseMusicClient",
    "qianqian": "QianqianMusicClient",
    "qq": "QQMusicClient",
    "soda": "SodaMusicClient",
}

# 不来自 Charles 快照、由 Melodex 自己实现搜索的原生源。
#
# fma / internetarchive 与 kuwo/netease/qq 的原生分支不同: 后三者在快照里仍有
# 客户端(只是效果差), 这两个源**根本没有**快照实现, 所以必须在这里放行,
# 否则 _search_impl 会在进入特判之前就报 unsupported source。
#
# soda 也走原生: 快照打的是 api.qishui.com/luna/pc/search/track, 汽水 2026-08 起
# 对 /luna/* 校验 X-Helios/X-Medusa 签名, 不签名恒 200+0 字节(见 soda_source.py)。
NATIVE_SEARCH_SOURCES = {"fma", "internetarchive", "soda"}


def load_client_class(source: str):
    from musicdl.modules import sources

    return getattr(sources, SOURCE_CLASSES[source])


def bilibili_display_name(name: str) -> str:
    """去掉 Bilibili 歌名里的导出残留尾巴。

    快照源(bilibili.py)用视频页标题 + 分P 名拼 song_name, 而大量 UP 主的
    投稿分P 名就是导出文件的原始名, 实测形态(2026-12-17 生产截图):
      《起蜂了》迪仔三角洲-studio_video_1797265164081-纯享版
      《蜂与你》纯享版-studio_video_1793156438498.mp4
    即 `-studio_video_<毫秒时间戳>` 段与结尾的 `.mp4` 扩展名对听歌毫无信息量。

    只剥这两样, 其余内容(括号修饰、分隔符)一律不动:
    - 去掉结尾 `.mp4`(大小写不敏感);
    - 去掉 `-studio_video_<数字>` 段;
    - 剥完只剩空白或为空时**保留原名**(宁可展示丑名, 不可展示空名)。

    ★ `-studio_video_` 前段(不含尾随分隔符)也剥: 实测形态
    `《蜂与你》纯享版-studio_video_1793156438498.mp4` 里分隔符在**前面**;
    两种位置都覆盖才符合"别把 studio_video 后面的内容展示出来"。
    """
    if not name:
        return name
    stripped = re.sub(r"(?i)\.mp4$", "", name.strip())
    stripped = re.sub(r"-?studio_video_\d+-?", "", stripped)
    stripped = stripped.strip(" -")
    return stripped if stripped else name


def song_to_payload(song: Any, source: str, rank: int) -> dict[str, Any]:
    raw = song.todict() if hasattr(song, "todict") else dict(song)
    status = raw.get("download_url_status") or {}
    probe = status.get("probe_status") if isinstance(status, dict) else {}
    if not isinstance(probe, dict):
        probe = {}
    size = strict_integer(raw.get("file_size_bytes") or probe.get("file_size_bytes"))
    headers = raw.get("default_download_headers") or {}
    raw_data = raw.get("raw_data") or {}
    lyric = strict_string(raw.get("lyric"))
    ext = strict_string(raw.get("ext")).removeprefix(".").lower()
    extra = {
        "_rank": str(rank),
        "provider": "charles-musicdl",
        "provider_commit": "b4cecd9d450ede6f5c8d4df08763668256dfee58",
    }
    if lyric:
        extra["lyric"] = lyric
    if headers:
        extra["download_headers"] = json.dumps(headers, ensure_ascii=False, separators=(",", ":"))
    if isinstance(raw_data, dict) and strict_string(raw_data.get("play_auth")):
        extra["play_auth"] = strict_string(raw_data.get("play_auth"))
    if ext in {"flac", "wav", "alac", "ape", "wv", "tta", "dsf", "dff"}:
        extra["has_lossless"] = "1"
    # 原唱标记: 快照把酷狗搜索响应的原始条目原样塞在 raw_data['search'] 里, 其中
    # `isoriginal` 是酷狗自己的标注(实测 2026-12: 晴天/周杰伦=1, 童声版/翻唱/Live=0)。
    # 只认 ==1; 0 一律不写 —— 0 里混着原唱本人的 Live/伴奏版, 标成"非原唱"会误伤。
    if source == "kugou" and isinstance(raw_data, dict):
        kugou_search = raw_data.get("search")
        if isinstance(kugou_search, dict):
            if strict_integer(kugou_search.get("isoriginal")) == KUGOU_IS_ORIGINAL:
                extra["is_original"] = "1"
    name = strict_string(raw.get("song_name"))
    if source == "bilibili":
        name = bilibili_display_name(name)
    return {
        "id": strict_string(raw.get("identifier")),
        "name": name,
        "artist": strict_string(raw.get("singers")),
        "album": strict_string(raw.get("album")),
        "album_id": "",
        "duration": strict_integer(raw.get("duration_s")),
        "size": size,
        "bitrate": strict_integer(raw.get("bitrate")),
        "source": source,
        "url": strict_string(raw.get("download_url")),
        "ext": ext,
        "cover": strict_string(raw.get("cover_url")),
        "link": "",
        "extra": extra,
        "is_invalid": not bool(raw.get("download_url")),
        "is_vip": False,
    }


def source_status() -> dict[str, Any]:
    """各源最近一次请求的观测状态, 供 /health 暴露。

    QQ 之前整条失效时是完全静默的, 光靠日志需要人去翻; 放到 /health 里之后, 巡检和
    监控也能直接看到"这个源在被限流 / 凭证过期 / 一首都没取到地址"。
    """
    return {
        "qq": qq_source.status(),
        "netease": netease_source.status(),
        "kuwo": kuwo_source.status(),
        "soda": soda_source.status(),
        "bilibili": bilibili_source.status(),
    }


def _fetch_verbatim_lyric(source: str, song: dict[str, Any]) -> str:
    """按源取该首歌的逐字歌词(内联 LRC); 源没实现或取不到则空串。

    注意: 这里刻意每次用 getattr 取函数而不是在导入期缓存, 测试才能照常打桩
    (mock.patch.object(netease_lyric, "fetch_verbatim_lyric"))。
    """
    if source == "netease":
        return netease_lyric.fetch_verbatim_lyric(strict_string(song.get("id")))
    if source == "kugou":
        # 酷狗按歌名/歌手检索(identifier 就是音频文件 hash, 一并带上提高命中)。
        return kugou_lyric.fetch_verbatim_lyric(
            strict_string(song.get("name")),
            strict_string(song.get("artist")),
            duration_s=strict_integer(song.get("duration")),
            file_hash=strict_string(song.get("id")),
        )
    return ""


def _enrich_verbatim_lyrics(songs: list[dict[str, Any]], source: str) -> None:
    """把能拿到的逐字歌词替换掉行级 LRC, 前端据此做卡拉OK逐字填色。

    当前两路(都只给自己的源用, 不做跨源匹配):
      - 网易 YRC: 明文逐字, 但覆盖稀(周杰伦多首原唱都没有 yrc 字段);
      - 酷狗 KRC: 覆盖主流中文原唱(晴天/稻香等), 是 YRC 的互补项。
    QQ 的 QRC 已是新加密格式(旧密钥全解不开), 暂不可用。
    整段是尽力而为: 任何失败都保留原有行级歌词, 绝不影响搜索本身。
    """
    module = {"netease": netease_lyric, "kugou": kugou_lyric}.get(source)
    if not songs or module is None or not module.verbatim_lyric_enabled():
        return
    targets = [song for song in songs if strict_string(song.get("name"))]
    if not targets:
        return
    try:
        with ThreadPoolExecutor(max_workers=min(6, len(targets))) as pool:
            results = list(pool.map(lambda song: _fetch_verbatim_lyric(source, song), targets))
    except Exception as error:
        LOGGER.warning("[%s] 逐字歌词批量获取异常: %s", source, error)
        return
    replaced = 0
    for song, verbatim in zip(targets, results):
        if not verbatim:
            continue
        extra = song.get("extra")
        if not isinstance(extra, dict):
            extra = {}
            song["extra"] = extra
        extra["lyric"] = verbatim
        extra["lyric_verbatim"] = "1"
        replaced += 1
    if replaced:
        LOGGER.info("[%s] 逐字歌词已应用 %d/%d 首", source, replaced, len(songs))


def _enrich_netease_chorus(songs: list[dict[str, Any]]) -> None:
    """把副歌起止写进 extra: 缓存命中部分**同步贴**上, 未命中的交给后台补。

    与酷我不同, 网易的搜索响应里没有 `payInfo.refrain_start` 这类字段, 只能额外打官方
    批量接口(`/api/song/chorus`)。之所以只打**一次**: 逐首请求会把搜索从 ~2s 拖回
    几十秒, 那是酷我快照的老毛病, 不能在这里重演。

    **为什么不能让搜索等它**(2026-11 实测后改): 网易是 `searchPrimarySources` 里的主力源,
    前台搜索会**等它完成才返回**, 所以同步补副歌的耗时直接算进用户等待 —— 实测同一关键词
    从 0.466s 变成 0.720s(+0.25s; 纯副歌请求本身 0.55~0.82s)。副歌只是给进度条画标记的
    **展示增强**, 不该让每次搜索都多等半秒。

    所以分成两半:
      1. **同步**: 只查进程内缓存(`cached_chorus_for`, 纯内存, 零延迟零请求),
         把之前后台补到过的副歌立刻贴上 —— 同一批歌的第二次搜索就完整了;
      2. **后台**: 起 1 个线程(不提高并发度)补未命中的, 补完整进缓存。

    整段包在 try/except 里: 任何失败都只记一条 warning, 绝不让搜索失败或变慢。
    """
    if not songs or not netease_chorus.chorus_enabled():
        return

    song_ids = [strict_string(song.get("id")) for song in songs if strict_string(song.get("id"))]
    if not song_ids:
        return

    applied = 0
    try:
        cached = netease_chorus.cached_chorus_for(song_ids)
    except Exception as error:  # 缓存层异常也不能影响搜索
        LOGGER.warning("[netease] 副歌缓存查询异常: %s", error)
        cached = {}
    for song in songs:
        item = cached.get(strict_string(song.get("id")))
        if not item:
            continue
        extra = song.get("extra")
        if not isinstance(extra, dict):
            extra = {}
            song["extra"] = extra
        extra["chorus_start_ms"] = str(item["start"])
        extra["chorus_end_ms"] = str(item["end"])
        applied += 1
    if applied:
        LOGGER.info("[netease] 副歌点位(缓存命中)已贴 %d/%d 首", applied, len(songs))

    def _run() -> None:
        try:
            netease_chorus.fetch_chorus_map(song_ids)
        except Exception as error:  # 增强项: 失败只留痕, 不影响搜索
            LOGGER.warning("[netease] 副歌点位后台补齐失败: %s", error)

    threading.Thread(target=_run, name="netease-chorus-enrich", daemon=True).start()


class _SingleFlightSlot:
    """一次进行中的搜索; 其余等价请求等它就绪后共享结果。"""

    __slots__ = ("done", "done_condition", "result", "error")

    def __init__(self) -> None:
        self.done = False
        self.done_condition = threading.Condition()
        self.result: dict[str, Any] | None = None
        self.error: BaseException | None = None


_single_flight_lock = threading.Lock()
_single_flight: dict[tuple, _SingleFlightSlot] = {}


def _run_single_flight(key: tuple, factory: Callable[[], dict[str, Any]]) -> dict[str, Any]:
    """并发等价请求只真正执行一次, 其余等待并共享同一份结果。

    这是很窄的用法: key 完全相同(source/keyword/limit/search_type/cookie)且在
    **同一时刻重叠**的请求才会合并。一旦第一个请求完成, 键就立刻删除 —— 所以它不会
    变成搜索缓存(下一次搜索仍会打到上游, 缓存语义仍由 Go 侧的 search_cache 负责)。
    """
    with _single_flight_lock:
        existing = _single_flight.get(key)
        if existing is not None:
            owner = False
            slot = existing
        else:
            slot = _SingleFlightSlot()
            _single_flight[key] = slot
            owner = True

    if not owner:
        with slot.done_condition:
            while not slot.done:
                slot.done_condition.wait()
        if slot.error is not None:
            raise slot.error
        # 浅拷贝: 调用方可能改 payload, 不能让它们互相污染。
        return dict(slot.result or {})

    try:
        slot.result = factory()
        return slot.result
    except BaseException as error:  # noqa: BLE001 - 原样传播给所有等待者
        slot.error = error
        raise
    finally:
        with slot.done_condition:
            slot.done = True
            slot.done_condition.notify_all()
        with _single_flight_lock:
            _single_flight.pop(key, None)


def search(
    payload: dict[str, Any],
    *,
    client_factory: Callable[..., Any] | None = None,
    work_dir: str,
) -> dict[str, Any]:
    """合并并发的等价搜索, 再走真正的实现。

    为什么要合并: 前端的「搜索」会**并发**发 type=song / lyric / album 三个请求, 而
    song 和 lyric 的源集合高度重叠(qq/netease 两边都有)。三个请求各自独立扇出, 同一个
    关键词的上游查询就被重复打了好几遍 —— 实测搜「亲爱的，热爱的」时 3 秒内 QQ 被查了
    **3 次**(3.47s / 4.19s / 0.95s), 酷我、网易也各重复。合并后并发等价请求只真正打一次
    上游, 其余直接共享结果。
    """
    if client_factory is not None:
        # 测试注入的 factory 不参与合并(否则不同用例会互相串结果)。
        return _search_impl(payload, client_factory=client_factory, work_dir=work_dir)
    key = (
        strict_string(payload.get("source")).lower(),
        strict_string(payload.get("keyword")),
        strict_integer(payload.get("limit")),
        strict_integer(payload.get("search_type")),
        strict_string(payload.get("cookie")),
    )
    return _run_single_flight(key, lambda: _search_impl(payload, client_factory=None, work_dir=work_dir))


def _search_impl(
    payload: dict[str, Any],
    *,
    client_factory: Callable[..., Any] | None = None,
    work_dir: str,
) -> dict[str, Any]:
    source = strict_string(payload.get("source")).lower()
    keyword = strict_string(payload.get("keyword"))
    limit = min(max(strict_integer(payload.get("limit")) or 20, 1), 100)
    if source not in SOURCE_CLASSES and source not in NATIVE_SEARCH_SOURCES:
        raise ValueError(f"unsupported source: {source}")
    if not keyword:
        raise ValueError("keyword is required")
    cookie = strict_string(payload.get("cookie"))
    # search_type 由 Go 侧传入: 0=普通搜歌, 7=按歌词片段检索。
    search_type = strict_integer(payload.get("search_type"))
    # 网易的歌词检索: Go 侧 type=lyric 会对 netease 也发 search_type=7, 但快照只会把关键词
    # 当歌名搜(搜歌词片段得到一堆同名垃圾), 所以这里换成网易自己的歌词检索接口(type=1006)。
    # 实测匿名可用(搜「都 是勇敢的」→ 孤勇者/陈奕迅原唱第 1 名)。
    if source == "netease" and search_type == LYRIC_SEARCH_TYPE and client_factory is None:
        try:
            songs = netease_source.search_by_lyric(keyword, limit, cookie=cookie)
        except netease_source.NeteaseRateLimited as error:
            LOGGER.warning("[netease] 歌词检索被上游限流 keyword=%r: %s", keyword, error)
            raise ValueError(f"netease lyric search rate limited: {error}") from error
        # 歌词改懒加载(见 lyric()): 这里不再为每首候选预取逐字歌词。
        return {"songs": songs}
    # 网易普通搜歌也走原生实现: 快照的 netease 客户端每首歌都要跑 8 档音质阶梯 + 探测下载
    # 地址, 实测 limit=20 要 131.7s(QQ 只要 1.7s), 超过 app 侧扇出预算就被整源丢掉 ——
    # 用户既等得久, 又拿不到网易结果。原生实现每首只打一次 eapi 地址请求(实测接口直接返回
    # 实际档位), 并发后整体 ~2s。开关 MELODEX_NETEASE_NATIVE_SEARCH=0 可整体退回快照。
    #
    # 曾经这里还按"可播率过低就退回快照"兜底, 已删: 没有会员 cookie 时网易付费曲本来就拿不到
    # 地址(实测 林俊杰 江南 可播率 0.40), 而回退会把它从 1s 变成 **132.0s** —— 拿不到地址的歌
    # 已标记 is_invalid, 前端验活本来就会隐藏它们, 直接返回原生结果反而又快又一致。
    if (
        source == "netease"
        and search_type != LYRIC_SEARCH_TYPE
        and client_factory is None
        and netease_source.native_search_enabled()
    ):
        try:
            native_songs = netease_source.search_songs(keyword, limit, cookie=cookie)
        except netease_source.NeteaseRateLimited as error:
            # 限流时**不能**返回空列表: 空列表会被上层解读成"这个关键词没货",
            # 播放链路上又变成 "provider returned no matching songs", 真实原因丢失。
            # 明确抛错让 sidecar 返回非 2xx, Go 侧就能把该源标成失败而不是静默空。
            LOGGER.warning("[netease] 搜索被上游限流 keyword=%r: %s", keyword, error)
            raise ValueError(f"netease search rate limited: {error}") from error
        # 歌词改懒加载(见 lyric()): 不再为每首候选预取逐字歌词(实测 +0.5s/次搜索)。
        # 副歌点位补一次批量请求(实测 1 次覆盖整页 9~10/10), 失败/关闭都不影响搜索本身。
        _enrich_netease_chorus(native_songs)
        return {"songs": native_songs}
    # QQ 走 Melodex 自有实现(见 qq_source 模块说明):快照的 QQ 取地址链路打的是 QQ 已
    # 停用的 u.y.qq.com,拿不到 purl 就会把所有 QQ 歌曲当作不可播丢弃,导致 QQ 源恒为空。
    if source == "qq" and client_factory is None:
        work_root = Path(work_dir)
        work_root.mkdir(parents=True, exist_ok=True)
        # QQ 的 musickey 只有 3 天寿命; 过期时 search 会自动用长期凭据换新 key,
        # 并通过这个 sink 把新 cookie 交回来, 由 Go 侧持久化(用户不用重新扫码)。
        refreshed: dict[str, str] = {}
        songs = qq_source.search(
            keyword, limit, cookie, work_dir=work_dir, search_type=search_type,
            refreshed_cookie_sink=refreshed,
        )
        result: dict[str, Any] = {"songs": songs}
        # 把"这次为空到底是为什么"明确带给 Go 侧。
        #
        # 背景(2026-10 真实事故)：「天龙八部之宿敌」是 QQ 付费曲(pay_down=1),
        # 取址拿不到 purl 被丢弃, Go 侧只看到"候选里没有这个 mid", 就一律报
        # no matching song identity 并告诉用户"已下架, 换一首"。但 code=2001
        # (QQ 限流)同样会让搜索直接返回空 —— 那种情况等一分钟重试就能播。
        # 两种混在一起时, 用户既不知道等也不知道换, 只能反复点播放。
        #
        # 这里按 qq_source 自己记录的最近一次搜索快照, 给出机器可读的原因,
        # Go 侧据此决定提示"稍后重试"还是"需要会员/换源"。
        if not songs:
            snapshot = qq_source.status()
            if snapshot.get("rate_limited"):
                result["empty_reason"] = "rate_limited"
            elif snapshot.get("candidates"):
                result["empty_reason"] = "paid_or_unavailable"
            else:
                result["empty_reason"] = "no_candidates"
        if refreshed.get("cookie"):
            result["refreshed_cookie"] = refreshed["cookie"]
        return result
    # Bilibili 走 Melodex 自有实现(见 bilibili_source.py 文件头): 快照对**每个分P**
    # 串行打 view + playurl + 一次探活, 20 条结果远超扇出预算 —— 实测用户只勾 bilibili
    # 时前台恒返回 0 首, "放一会儿"再搜才命中后台补齐写好的缓存(2026-12-17 用户报的正是这个)。
    # 原生实现搜索 1 次 + 每首取址 1 次并发, 实测 6 首 1.4s 全部可播。
    if source == "bilibili" and client_factory is None:
        return {"songs": bilibili_source.search(keyword, limit, cookie=cookie)}
    # 酷我走 Melodex 自有实现(见 kuwo_source 模块说明):快照对每首歌跑 22 档音质阶梯
    # + 逐档探活(实测 limit=20 要 83.7s), 而且把付费曲的 11 秒试听片段判定为"可播"。
    # 原生实现每首只打 1 次取址请求(实测 ~0.6s), 并按 fpay/PAY 掩码 + 时长比对
    # 把试听片段明确标为不可播, 让前端验活隐藏它们。
    if source == "kuwo" and client_factory is None:
        return {"songs": kuwo_source.search(keyword, limit, cookie=cookie)}
    # 汽水走 Melodex 自有实现(见 soda_source.py 文件头): 快照的搜索接口从 2026-08
    # 起要求 X-Helios/X-Medusa 签名, 不签名恒 200+0 字节。签名交给独立 Node 服务
    # (soda_signer/), 未配置时抛 SodaSignerUnavailable —— 明确报错而不是静默空列表。
    if source == "soda" and client_factory is None:
        return {"songs": soda_source.search(keyword, limit, cookie=cookie)}
    # FMA / Internet Archive: 公开 CC / 公有领域音源, 无需账号。没有快照客户端,
    # 走 Melodex 自己的实现(provider_bridge/fma_source.py / internetarchive_source.py)。
    # 正常路径下它们只在显式 sources= 里或默认扇出里出现, 失败只影响自己。
    if source == "fma" and client_factory is None:
        return {"songs": fma_source.search(keyword, limit, cookie=cookie)}
    if source == "internetarchive" and client_factory is None:
        return {"songs": internetarchive_source.search(keyword, limit, cookie=cookie)}
    if client_factory is None:
        client_factory = load_client_class(source)
    work_root = Path(work_dir)
    work_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="search-", dir=work_root) as search_work_dir:
        # 注意: 必须连客户端构造一起包住。快照里不少源在 __init__ 阶段就要访问上游
        # (apple 就在构造 authorization 头时调 _fetchtoken), 只包 search() 会漏掉它们。
        try:
            client = client_factory(
                search_size_per_source=limit,
                search_size_per_page=limit,
                default_search_cookies=cookie,
                default_download_cookies=cookie,
                disable_print=True,
                work_dir=search_work_dir,
            )
            songs = client.search(keyword=keyword)
        except Exception as error:
            # 不允许静默失败: 上游失效时必须留下"哪个源、为什么"的痕迹, 而不是只有
            # 一句 Python 异常名让排查的人自己猜。
            hint = SOURCE_FAILURE_HINTS.get(source, "")
            LOGGER.warning(
                "[%s] 搜索失败 keyword=%r limit=%d: %s: %s%s",
                source, keyword, limit, type(error).__name__, error,
                " —— " + hint if hint else "",
            )
            raise
        result = {
            "songs": [
                song_to_payload(song, source, rank)
                for rank, song in enumerate(songs[:limit])
            ]
        }
        if source in {"netease", "kugou"}:
            _enrich_verbatim_lyrics(result["songs"], source)
        return result


def resolve(payload: dict[str, Any]) -> dict[str, Any]:
    """按歌曲 ID 直接解析下载地址(**不搜索**)。

    只有"已知 id 即可取址"的源走这里(qq / netease)。播放与批量下载对歌单、专辑里
    的歌走这条路径, 避免把"取一首歌的地址"退化成一整次关键词搜索 —— 批量场景下
    几秒内十几条搜索会触发上游限流(QQ code=2001 / 网易 405), 表现为部分歌下载失败。

    返回空 url 表示这条路径没拿到地址, 由 Go 侧回退到原有搜索取址; 绝不在这里抛错,
    否则一次上游抖动会把整条播放链路变成 502。
    """
    source = strict_string(payload.get("source")).lower()
    song_id = strict_string(payload.get("id"))
    cookie = strict_string(payload.get("cookie"))
    if not source or not song_id:
        raise ValueError("resolve requires source and id")
    result: dict[str, Any] = {"url": "", "ext": ""}
    if source == "qq":
        refreshed: dict[str, str] = {}
        resolved = qq_source.resolve_by_mid(song_id, cookie, refreshed_cookie_sink=refreshed)
        if refreshed.get("cookie"):
            result["refreshed_cookie"] = refreshed["cookie"]
    elif source == "netease":
        resolved = netease_source.resolve_by_id(song_id, cookie)
    elif source == "soda":
        # 汽水: track_v2 → url_player_info → PlayInfoList; 返回 url + play_auth,
        # 由 Go 侧按 PlayAuth 解密(cenc-aes-ctr)。
        resolved = soda_source.resolve_by_id(song_id, cookie)
    elif source == "fma":
        # 曲目页解析真实 fileUrl; 失败回空 url, 由 Go 侧回退搜索取址。
        resolved = fma_source.resolve_by_id(song_id, cookie=cookie)
    elif source == "internetarchive":
        # archive.org 的下载直链是确定性的, 只需按 identifier/name 拼接。
        resolved = internetarchive_source.resolve_by_id(song_id, cookie=cookie)
    else:
        raise ValueError(f"resolve is not supported for source: {source}")
    result["url"] = strict_string(resolved.get("url"))
    result["ext"] = strict_string(resolved.get("ext"))
    if strict_string(resolved.get("play_auth")):
        result["play_auth"] = strict_string(resolved.get("play_auth"))
    return result


def lyric(payload: dict[str, Any]) -> dict[str, Any]:
    """按歌曲标识按需取歌词。

    搜索不再内联歌词(QQ 实测占 63% 搜索耗时, 网易 ~0.5s), 改由播放/歌词面板按需调用;
    这里要保证懒加载拿到的歌词**不比内联时差**, 所以网易先试逐字(YRC)再回退行级。
    """
    source = strict_string(payload.get("source")).lower()
    song_id = strict_string(payload.get("id"))
    cookie = strict_string(payload.get("cookie"))
    if not source or not song_id:
        raise ValueError("source and id are required")
    if payload.get("inline_translations") is True:
        pairs = []
        if source == "qq":
            lines = qq_source.inline_translations(song_id, cookie, pairs)
        elif source == "netease":
            lines = netease_lyric.fetch_verbatim_lyric(song_id, translations_only=True, pairs=pairs)
        else:
            # 只用严格同版本的译文作对照；播放仍使用请求渠道自己的原文和时间轴。
            name, artist = strict_string(payload.get("name")), strict_string(payload.get("artist"))
            duration = strict_integer(payload.get("duration"))
            lines = kugou_lyric.fetch_verbatim_lyric(
                name, artist, duration_s=duration, file_hash=song_id if source == "kugou" else "",
                translations_only=True, pairs=pairs,
            ) if source != "soda" and source in SOURCE_CLASSES and name and artist and duration else ""
        return {"inline_translations": lines, "pairs": pairs}
    if source == "netease":
        # 逐字(YRC)优先: 内联时代 enricht 拿的就是它, 懒加载不能退化成只有行级。
        if netease_lyric.verbatim_lyric_enabled():
            verbatim = netease_lyric.fetch_verbatim_lyric(song_id)
            if verbatim:
                return {"lyric": verbatim}
        return {"lyric": netease_source.fetch_lyric(song_id, cookie=cookie)}
    if source == "qq":
        return {"lyric": qq_source.fetch_lyric(song_id, cookie=cookie)}
    if source == "soda":
        return {"lyric": soda_source.fetch_lyric(song_id, cookie=cookie)}
    if source == "kuwo":
        return {"lyric": kuwo_source.fetch_lyric(song_id, cookie=cookie)}
    raise ValueError(f"lyrics unsupported for source: {source}")
