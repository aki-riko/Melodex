"""NetEase collection adapter hosted by the provider sidecar."""

from __future__ import annotations

import logging
import time
from urllib.parse import quote, urlencode

from provider_bridge.collection_common import (
    at,
    category_payload,
    collection_payload,
    integer,
    join_names,
    link_id,
    list_value,
    object_value,
    page_limit,
    string,
    track_payload,
)
from provider_bridge.platform_http import PlatformHTTP


BASE_URL = "https://music.163.com"

LOGGER = logging.getLogger(__name__)

# 歌单详情接口只回前 10 首(2026-12 实测: trackCount=40, tracks=10, trackIds=40),
# 剩下的要按 trackIds 打 /api/song/detail 批量补齐。按 200 一批, URL 长度与上游
# 上限都宽裕(实测请求 40 个 id 一次完成)。
PLAYLIST_TRACK_DETAIL_CHUNK = 200

# 详情接口偶发风控响应(code=-462「绑定手机后…」)时的有限重试。
# 生产实测(NAS 出口, 2026-12): 不带设备 cookie 时 /api/album 连续 6/6 全被 -462
# 拦截; 带上设备 cookie 后 6/6 正常。重试是第二道保险, 不指望它扛全部风控。
DETAIL_RETRIES = 3
DETAIL_RETRY_BACKOFF_SECONDS = (0.4, 0.9)


class NeteaseCollections:
    source = "netease"

    def __init__(self, cookie: str = "", session=None):
        self.cookie = string(cookie)
        self.http = PlatformHTTP(cookie, session)

    def _headers(self) -> dict[str, str]:
        """web API 请求头: 必须带设备 cookie。

        ★ 2026-12 真机坐实: 同一出口 IP 下, `/api/album/<id>` 不带设备 cookie
        连续 6 次全回 `code=-462`(「绑定手机后，可进行下一步操作哦~」), 带上
        `os=pc; appver=; osver=; deviceId=pyncm!` 后 6/6 正常。歌单详情/**1 次**
        偶发被拦同样会表现为「歌单是空的」。设备 cookie 与 eapi 用的是同一份,
        口径见 `netease_source._cookies_for`, 不在这里另抄一份。
        """
        from provider_bridge import netease_source  # 懒导入: 避免适配器与原生源互相导入

        return {"Cookie": netease_source.cookies_for(self.cookie)}

    def _detail_payload(self, url: str, key: str):
        """取详情 payload; 响应里没有目标键时有限重试并带出上游 code。

        只对"没有目标 payload"重试: 有 payload 就是成功; 网络异常仍按原样抛出
        (与改动前一致, 不把一次故障放大成三次请求)。
        """
        last_code, last_message = "", ""
        for attempt in range(DETAIL_RETRIES):
            payload = self.http.get(url, headers=self._headers())
            if isinstance(payload, dict) and object_value(payload.get(key)):
                return payload
            if isinstance(payload, dict):
                last_code = string(payload.get("code"))
                last_message = string(payload.get("message")) or string(at(payload, "data", "blockText"))
            if attempt + 1 < DETAIL_RETRIES:
                LOGGER.warning(
                    "[netease] %s 详情响应为空(code=%s %s), 第 %d 次重试",
                    key, last_code or "?", last_message, attempt + 1,
                )
                if DETAIL_RETRY_BACKOFF_SECONDS:
                    delay = DETAIL_RETRY_BACKOFF_SECONDS[
                        min(attempt, len(DETAIL_RETRY_BACKOFF_SECONDS) - 1)
                    ]
                    if delay > 0:
                        time.sleep(delay)
        raise ValueError(
            f"netease {key} response is empty(code={last_code or '?'} {last_message})".strip()
        )

    def search_playlist(self, keyword: str, **_):
        return self._playlists(at(self._search(keyword, 1000), "result", "playlists"))

    def search_album(self, keyword: str, **_):
        return self._albums(at(self._search(keyword, 10), "result", "albums"))

    def _search(self, keyword: str, search_type: int):
        return self.http.post_form(
            BASE_URL + "/api/search/get/web",
            {"s": string(keyword), "type": search_type, "limit": 30, "offset": 0},
            headers=self._headers(),
        )

    def playlist(self, identifier: str, **_):
        identifier = string(identifier)
        if not identifier:
            raise ValueError("netease playlist id is empty")
        payload = self._detail_payload(
            BASE_URL + "/api/v6/playlist/detail?" + urlencode({"id": identifier, "n": 1000, "s": 8}),
            "playlist",
        )
        raw = object_value(payload.get("playlist"))
        if not raw:
            raise ValueError("netease playlist response is empty")
        tracks = self._complete_playlist_tracks(
            list_value(raw.get("tracks")), list_value(raw.get("trackIds"))
        )
        return self._playlist(raw), self._songs(tracks)

    def _complete_playlist_tracks(self, tracks, track_ids):
        """按 trackIds 补齐歌单曲目。

        ★ 2026-12 真实缺陷: `/api/v6/playlist/detail` 现在只回**前 10 首**
        (`trackCount=40, tracks=10, trackIds=40`), 而 `trackIds` 是全量的。
        只读 `tracks` 会让用户打开网易歌单只看到 10 首(导入歌单同理), 表现为
        「歌单缺歌/几乎是空的」。缺的那些用官方 `/api/song/detail` 批量取详情
        (格式与 tracks 一致, `_songs` 两套字段都认)。
        """
        ids = [string(object_value(item).get("id")) for item in list_value(track_ids)]
        ids = [identifier for identifier in ids if identifier]
        if not ids:
            # 旧响应可能没有 trackIds; 保持原有行为, 不猜。
            return tracks
        by_id = {}
        for item in tracks:
            raw = object_value(item)
            identifier = string(raw.get("id"))
            if identifier:
                by_id[identifier] = raw
        missing = [identifier for identifier in ids if identifier not in by_id]
        if not missing:
            return tracks
        # 懒导入: 避免 sidecar 启动时 collections 与原生搜索模块互相导入。
        from provider_bridge import netease_source

        for start in range(0, len(missing), PLAYLIST_TRACK_DETAIL_CHUNK):
            chunk = missing[start:start + PLAYLIST_TRACK_DETAIL_CHUNK]
            by_id.update(netease_source.song_details(self.http, chunk))
        ordered = [by_id[identifier] for identifier in ids if identifier in by_id]
        if len(ordered) < len(ids):
            LOGGER.warning(
                "[netease] 歌单详情缺 %d/%d 首(上游未返回), 已按 trackIds 尽量补齐",
                len(ids) - len(ordered), len(ids),
            )
        return ordered

    def album(self, identifier: str, **_):
        identifier = string(identifier)
        if not identifier:
            raise ValueError("netease album id is empty")
        payload = self._detail_payload(BASE_URL + "/api/album/" + quote(identifier, safe=""), "album")
        raw = object_value(payload.get("album"))
        if not raw:
            raise ValueError("netease album response is empty")
        # ★ 2026-12 真实缺陷: 歌曲列表在 `album.songs`, **不在顶层 `songs`**。
        # 读顶层会让专辑详情恒为空(前端表现为"搜出来的网易云专辑里面是空的"),
        # 实测 `/api/album/2866725` → 顶层 songs=0, album.songs=14。
        # 顶层兜底保留: 旧版响应/其他入口曾把 songs 放在顶层, 两种形状都要认。
        songs = raw.get("songs") or payload.get("songs")
        return self._album(raw), self._songs(songs)

    def parse_playlist(self, link: str, **_):
        identifier = link_id(link, "id")
        if not identifier:
            raise ValueError("netease playlist link has no id")
        return self.playlist(identifier)

    def parse_album(self, link: str, **_):
        identifier = link_id(link, "id")
        if not identifier:
            raise ValueError("netease album link has no id")
        return self.album(identifier)

    def recommend(self, **_):
        payload = self.http.get(
            BASE_URL + "/api/personalized/playlist?limit=30", headers=self._headers()
        )
        return self._playlists(payload.get("result"))

    def categories(self, **_):
        values = (
            ("语种", "华语"), ("语种", "欧美"), ("语种", "日语"), ("语种", "韩语"),
            ("风格", "流行"), ("风格", "摇滚"), ("风格", "民谣"), ("风格", "电子"),
            ("场景", "学习"), ("场景", "运动"), ("场景", "夜晚"), ("情感", "怀旧"),
        )
        return [category_payload(identifier=name, source=self.source, name=name, group=group) for group, name in values]

    def category(self, category_id: str, page: int = 1, limit: int = 30, **_):
        page, limit = page_limit(page, limit)
        query = urlencode({
            "cat": string(category_id), "order": "hot", "total": "true",
            "limit": limit, "offset": (page - 1) * limit,
        })
        return self._playlists(self.http.get(
            BASE_URL + "/api/playlist/list?" + query, headers=self._headers()
        ).get("playlists"))

    def search_user(self, keyword: str, **_):
        """按昵称搜索用户, 把昵称换成数字 uid。

        2026-12 真实探测: `POST /api/search/get/web type=1002` 搜「伤心的律师」
        精确命中 `userId=470170473`(nickname/avatarUrl/playlistCount 齐全),
        匿名 + 设备 cookie 即可, 不需要登录。前端拿到候选后再按 uid 拉歌单。
        """
        keyword = string(keyword)
        if not keyword:
            return []
        payload = self._search(keyword, 1002)
        users = []
        for raw_value in list_value(at(payload, "result", "userprofiles")):
            raw = object_value(raw_value)
            user_id = string(raw.get("userId"))
            if not user_id:
                continue
            users.append({
                "user_id": user_id,
                "nickname": string(raw.get("nickname")),
                "avatar": string(raw.get("avatarUrl")),
                "playlist_count": integer(raw.get("playlistCount")),
            })
        return users

    def user_playlists(self, page: int = 1, limit: int = 50, user_id: str = "", **_):
        """查看指定用户(或当前登录账号)的歌单。

        2026-12 真实探测: 不带 MUSIC_U、只带设备 cookie 请求
        `/api/user/playlist?uid=639943` 返回 code=200 与 11 张歌单 —— 查看他人
        公开歌单**不需要目标用户登录**, 也不需要我们自己登录。不存在的 uid
        返回 code=200 + 空列表(由前端展示「该用户没有公开歌单」)。
        """
        uid = string(user_id)
        if not uid:
            account = self.http.get(BASE_URL + "/api/nuser/account/get", headers=self._headers())
            uid = string(at(account, "profile", "userId")) or string(at(account, "account", "id"))
        if not uid:
            raise ValueError("netease login cookie is required")
        page, limit = page_limit(page, limit, 50)
        query = urlencode({"uid": uid, "limit": limit, "offset": (page - 1) * limit})
        payload = self.http.get(
            BASE_URL + "/api/user/playlist?" + query, headers=self._headers()
        )
        code = payload.get("code")
        if code not in (None, 200):
            raise ValueError(f"netease user playlists failed(code={code})")
        return self._playlists(payload.get("playlist"))

    def _songs(self, value):
        result = []
        for raw_value in list_value(value):
            raw = object_value(raw_value)
            identifier = string(raw.get("id"))
            if not identifier:
                continue
            album = object_value(raw.get("al")) or object_value(raw.get("album"))
            artists = raw.get("ar") if raw.get("ar") is not None else raw.get("artists")
            duration_ms = integer(raw.get("dt")) or integer(raw.get("duration"))
            album_id = string(album.get("id"))
            result.append(track_payload(
                identifier=identifier,
                source=self.source,
                name=string(raw.get("name")),
                artist=join_names(artists),
                album=string(album.get("name")),
                album_id=album_id,
                duration=duration_ms // 1000,
                cover=string(album.get("picUrl")),
                extra={"song_id": identifier, "album_id": album_id},
            ))
        return result

    def _playlists(self, value):
        return [item for item in (self._playlist(object_value(raw)) for raw in list_value(value)) if item["id"]]

    def _playlist(self, raw):
        identifier = string(raw.get("id"))
        cover = string(raw.get("coverImgUrl")) or string(raw.get("picUrl"))
        return collection_payload(
            identifier=identifier,
            source=self.source,
            name=string(raw.get("name")),
            creator=string(at(raw, "creator", "nickname")),
            description=string(raw.get("description")),
            cover=cover,
            link="https://music.163.com/playlist?id=" + identifier,
            track_count=integer(raw.get("trackCount")),
            play_count=integer(raw.get("playCount")),
        )

    def _albums(self, value):
        return [item for item in (self._album(object_value(raw)) for raw in list_value(value)) if item["id"]]

    def _album(self, raw):
        identifier = string(raw.get("id"))
        return collection_payload(
            identifier=identifier,
            source=self.source,
            name=string(raw.get("name")),
            creator=join_names(raw.get("artists")),
            description=string(raw.get("description")),
            cover=string(raw.get("picUrl")),
            link="https://music.163.com/album?id=" + identifier,
            track_count=integer(raw.get("size")),
        )

