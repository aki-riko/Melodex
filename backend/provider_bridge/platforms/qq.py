"""QQ Music collection adapter hosted by the provider sidecar."""

from __future__ import annotations

import re
from urllib.parse import urlencode

from provider_bridge.collection_common import (
    at,
    category_payload,
    collection_payload,
    first,
    first_integer,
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


LEGACY_URL = "https://c.y.qq.com"
MUSIC_U_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg"
HEADERS = {"Referer": "https://y.qq.com/"}


class QQCollections:
    source = "qq"

    def __init__(self, cookie: str = "", session=None):
        self.cookie = string(cookie)
        self.http = PlatformHTTP(cookie, session)

    def search_playlist(self, keyword: str, **_):
        return self._playlists(at(self._search(keyword, 3), "req", "data", "body", "songlist", "list"))

    def search_album(self, keyword: str, **_):
        return self._albums(at(self._search(keyword, 2), "req", "data", "body", "album", "list"))

    def _search(self, keyword: str, search_type: int):
        payload = {"req": {
            "module": "music.search.SearchCgiService",
            "method": "DoSearchForQQMusicDesktop",
            "param": {"query": string(keyword), "num_per_page": 30, "page_num": 1, "search_type": search_type},
        }}
        return self.http.post_json(MUSIC_U_URL, payload, headers=HEADERS)

    def playlist(self, identifier: str, **_):
        identifier = string(identifier)
        if not identifier:
            raise ValueError("qq playlist id is empty")
        query = urlencode({"type": 1, "json": 1, "utf8": 1, "onlysong": 0, "disstid": identifier, "format": "json"})
        payload = self.http.get(LEGACY_URL + "/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?" + query, headers=HEADERS)
        items = list_value(payload.get("cdlist"))
        if not items:
            raise ValueError("qq playlist response is empty")
        raw = object_value(items[0])
        return self._playlist(raw), self._songs(raw.get("songlist"))

    def album(self, identifier: str, **_):
        identifier = string(identifier)
        if not identifier:
            raise ValueError("qq album id is empty")
        query = urlencode({"albummid": identifier, "format": "json"})
        payload = self.http.get(LEGACY_URL + "/v8/fcg-bin/fcg_v8_album_info_cp.fcg?" + query, headers=HEADERS)
        raw = object_value(payload.get("data"))
        if not raw:
            raise ValueError("qq album response is empty")
        return self._album(raw), self._songs(raw.get("list"))

    def parse_playlist(self, link: str, **_):
        identifier = link_id(link, "id", "disstid")
        if not identifier:
            raise ValueError("qq playlist link has no id")
        return self.playlist(identifier)

    def parse_album(self, link: str, **_):
        identifier = link_id(link, "albummid")
        if not identifier:
            raise ValueError("qq album link has no id")
        return self.album(identifier)

    def recommend(self, **_):
        return self.category("10000000", 1, 30)

    def categories(self, **_):
        payload = self.http.get(
            LEGACY_URL + "/splcloud/fcgi-bin/fcg_get_diss_tag_conf.fcg?format=json", headers=HEADERS
        )
        result = []
        for group_value in list_value(at(payload, "data", "categories")):
            group = object_value(group_value)
            group_name = string(group.get("categoryGroupName"))
            for item_value in list_value(group.get("items")):
                item = object_value(item_value)
                identifier = string(item.get("categoryId"))
                name = string(item.get("categoryName"))
                if identifier and name:
                    result.append(category_payload(
                        identifier=identifier, source=self.source, name=name,
                        group=group_name, hot=identifier == "10000000",
                    ))
        return result

    def category(self, category_id: str, page: int = 1, limit: int = 30, **_):
        page, limit = page_limit(page, limit)
        start = (page - 1) * limit
        query = urlencode({
            "format": "json", "categoryId": string(category_id), "sortId": 5,
            "sin": start, "ein": start + limit - 1,
        })
        payload = self.http.get(LEGACY_URL + "/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?" + query, headers=HEADERS)
        return self._playlists(at(payload, "data", "list"))

    def search_user(self, keyword: str, **_):
        """QQ 音乐没有公开的用户搜索接口。

        2026-12 实测: musicu `SearchCgiService` 各 search_type 的 `body.user.list`
        恒为空(连「周杰伦」「林俊杰」都查不到), 也没有可用的老 soso 用户搜索接口。
        因此只能让用户填数字 uin 或 QQ 音乐个人主页链接。
        """
        raise ValueError("QQ 音乐不支持按昵称搜索用户,请填写数字 uin 或用户主页链接")

    def user_playlists(self, page: int = 1, limit: int = 50, user_id: str = "", **_):
        """查看指定用户(或当前登录账号)创建的歌单。

        2026-12 真实探测:
          · 匿名请求 `fcg_user_created_diss?hostuin=<uin>` 即可拿到他人公开歌单,
            不需要登录目标账号;
          · 对方隐藏歌单/uin 不存在时上游回 `code=4000 "check privacy error!"`
            且没有 data —— 必须如实报错, 静默返回空列表会让用户以为「他没有歌单」。

        ★ 该接口的字段名与搜索/分类接口**不同**(真实响应实测):
          diss_name / diss_cover / song_cnt / listen_num / tid,
          而没有 dissid/dissname/imgurl/song_count/listennum。
          过去 `_playlist` 只认后者, 于是「我的 QQ 歌单」一直是空的。
        """
        uin = string(user_id) or self._cookie_uin()
        if not uin:
            raise ValueError("qq login cookie is required")
        page, limit = page_limit(page, limit, 50)
        query = urlencode({"hostuin": uin, "sin": (page - 1) * limit, "size": limit, "format": "json"})
        payload = self.http.get(
            LEGACY_URL + "/rsc/fcgi-bin/fcg_user_created_diss?" + query, headers=HEADERS
        )
        items = at(payload, "data", "disslist")
        if items is None:
            items = at(payload, "data", "list")
        if items is None:
            code = string(payload.get("code"))
            message = string(payload.get("message"))
            raise ValueError(
                f"该用户未公开歌单或用户 ID 不存在(code={code or '?'} {message})"
            )
        # 列表项里没有 creator, 昵称在 data.hostname 上; 带上它卡片才显示归属人。
        return self._playlists(items, creator=string(at(payload, "data", "hostname")))

    def _cookie_uin(self):
        for part in self.cookie.split(";"):
            name, separator, value = part.strip().partition("=")
            if separator and name.strip().lower() in {"uin", "qqmusic_uin", "wxuin"}:
                candidate = value.strip().lstrip("o")
                if re.fullmatch(r"\d+", candidate):
                    return candidate
        return ""

    def _songs(self, value):
        result = []
        for raw_value in list_value(value):
            raw = object_value(raw_value)
            identifier = first(raw, "songmid", "mid", "songid")
            if not identifier:
                continue
            album = object_value(raw.get("album"))
            album_id = first(raw, "albummid") or string(album.get("mid"))
            album_name = first(raw, "albumname") or string(album.get("name"))
            artists = raw.get("singer") if raw.get("singer") is not None else raw.get("singer_list")
            extra = {"songmid": identifier, "album_mid": album_id}
            if integer(at(raw, "pay", "paytrackprice")) > 0:
                extra["is_paid"] = "1"
            # ★ 这里**绝不能**写 has_lossless(2026-11 修)。
            #
            # sizeflac > 0 的含义是「平台上存在 FLAC 版本」, 不是「我们这条能取到 FLAC」。
            # 歌单/专辑接口不解析下载地址(track_payload 的 url 恒为空), 所以此刻我们
            # 对真正能拿到什么格式**一无所知**。而 has_lossless 的契约是「已解析出真实
            # 下载地址且其为无损扩展名」(见 app.py 的 song_to_payload 与 qq_source.py)。
            #
            # 谎报的代价(真机坐实, 日志来源 NAS 生产环境):
            #   付费曲 is_paid=1 标了 has_lossless=1 → stream_quality.go 判定
            #   「副本有损而在线无损, 该让位」→ 放弃本地副本回源 → 上游给的仍是同一个
            #   640k ogg(17,095,734 字节, 与副本一字节不差) → 每次播放白传 16.3 MB,
            #   音质分毫未涨。日志原文:
            #     [stream] 副本为有损(ogg),在线源声明无损,改走在线 rel="深蓝泡沫 - Hotcell.ogg"
            #     [stream-range] resolved ... total=17095734 ext="ogg"
            #
            # 想保留「平台有无损版本」这个信息, 请用别的字段名, 不要复用这个已承载
            # 取址结论的键 —— 它同时被 stream_quality.go 与前端 playerAutoDownload.js
            # 当作「在线一定给得出无损」的硬证据使用。
            if integer(raw.get("sizeflac")) > 0:
                extra["lossless_available"] = "1"
            result.append(track_payload(
                identifier=identifier, source=self.source, name=first(raw, "songname", "name"),
                artist=join_names(artists), album=album_name, album_id=album_id,
                duration=integer(raw.get("interval")), cover=self._album_cover(album_id), extra=extra,
            ))
        return result

    def _playlists(self, value, creator: str = ""):
        return [
            item for item in (self._playlist(object_value(raw), creator=creator) for raw in list_value(value))
            if item["id"]
        ]

    def _playlist(self, raw, creator: str = ""):
        # 搜索/分类接口: dissid/disstid;用户歌单接口: tid(整数, 0 表示目录项不是歌单)。
        identifier = first(raw, "dissid", "disstid")
        if not identifier:
            tid = integer(raw.get("tid"))
            identifier = str(tid) if tid else ""
        return collection_payload(
            identifier=identifier, source=self.source,
            name=first(raw, "dissname", "diss_name", "name"),
            creator=creator or string(at(raw, "creator", "name")),
            description=string(raw.get("introduction")),
            cover=first(raw, "imgurl", "logo", "diss_cover"),
            link="https://y.qq.com/n/ryqq/playlist/" + identifier,
            track_count=first_integer(raw, "song_count", "songnum", "song_cnt"),
            play_count=first_integer(raw, "listennum", "listen_num"),
        )

    def _albums(self, value):
        return [item for item in (self._album(object_value(raw)) for raw in list_value(value)) if item["id"]]

    def _album(self, raw):
        identifier = first(raw, "albumMID", "mid")
        return collection_payload(
            identifier=identifier, source=self.source, name=first(raw, "albumName", "name"),
            creator=first(raw, "singerName", "singername"), description=string(raw.get("desc")),
            cover=first(raw, "albumPic") or self._album_cover(identifier),
            link="https://y.qq.com/n/ryqq/albumDetail/" + identifier,
            track_count=first_integer(raw, "song_count", "total_song_num"),
        )

    @staticmethod
    def _album_cover(identifier: str) -> str:
        return "https://y.gtimg.cn/music/photo_new/T002R300x300M000" + identifier + ".jpg" if identifier else ""

