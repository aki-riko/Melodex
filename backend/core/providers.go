package core

import (
	"context"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/aki-riko/Melodex/backend/internal/provider/bridge"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

type SearchFunc func(keyword string) ([]model.Track, error)
type SearchPlaylistFunc func(keyword string) ([]model.RemoteCollection, error)
type PlaylistCategoriesFunc func() ([]model.RemoteCategory, error)
type CategoryPlaylistsFunc func(string, int, int) ([]model.RemoteCollection, error)
type QRLoginCreateFunc func() (*model.LoginChallenge, error)
type QRLoginCheckFunc func(string) (*model.LoginResult, error)
type UserPlaylistsFunc func(page, limit int) ([]model.RemoteCollection, error)

// UserProfilePlaylistsFunc 查看**指定用户**的公开歌单(不是当前登录账号自己的)。
// 与 UserPlaylistsFunc 分开而不是加参数:两者的语义完全不同 —— 一个靠 cookie
// 定位"我是谁",一个靠显式 uid 定位"看谁";合一容易在调用处传错。
type UserProfilePlaylistsFunc func(userID string, page, limit int) ([]model.RemoteCollection, error)

// UserSearchFunc 按昵称搜索平台用户,用于把昵称换成数字用户 ID。
//
// 2026-12 实测: 网易 /api/search/get/web type=1002 按昵称能精确命中
// (「伤心的律师」→ userId=470170473); QQ 音乐没有公开用户搜索接口, 不在
// userSearchSourceNames 里 —— 返回 nil 表示该源只能填数字 uin。
type UserSearchFunc func(keyword string) ([]model.RemoteUser, error)

var (
	allProviderNames        = []string{"netease", "qq", "kugou", "kuwo", "migu", "fivesing", "jamendo", "joox", "qianqian", "soda", "bilibili", "apple", "fma", "internetarchive"}
	collectionProviderNames = []string{"netease", "qq", "kugou", "kuwo", "migu"}
	// defaultProviderNames 是歌曲搜索默认扇出的源。apple 已从中摘除(2026-09):
	// 实测其上游已变(快照正则写死旧 JWT 头 (?=eyJh), Apple 改发 eyJ0 开头), 每次搜索
	// 必然 502、恒返回 0 首, 白占一个扇出槽位; 即便在 bridge 层修好 token 获取, 没有
	// Apple Music 登录态(media-user-token)时拿到的也只是 AudioPrev 试听片段, 会让搜索结果
	// 混入"验活能过、实际只有试听"的假候选。仍保留在 allProviderNames/bridge 白名单里,
	// 需要时(如拿到 Apple 会员登录态)可显式指定 sources=apple 重新启用。
	//
	// fma / internetarchive 是 2026-12 新增的合法 CC / 公有领域源(sidecar 原生实现):
	// 它们不依赖登录会员, 常有真 FLAC。加入默认扇出是因为前端没有源勾选 UI ——
	// 不进默认名单用户就完全用不到。两者都很慢(尤其 archive.org 国内要过代理),
	// 但搜索链路有"主力源早退 + 后台补齐", 前台不会被它们拖住。
	defaultProviderNames = []string{"netease", "qq", "kugou", "kuwo", "migu", "qianqian", "soda", "fma", "internetarchive"}
	// recommendProviderNames:能返回"推荐歌单"的源。
	// migu 于 2026-08-15 的 b681335(歌单流程迁移到 sidecar)时被漏掉,
	// 但 provider_bridge/platforms/migu.py 其实有 recommend()(走 search_playlist("华语")),
	// 2026-10-25 生产实测可稳定返回 20 张。推荐内容本来就偏少,补回来。
	recommendProviderNames = []string{"netease", "qq", "kugou", "kuwo", "migu"}
	userLibrarySourceNames = []string{"netease", "qq"}
	// userSearchSourceNames:能按昵称搜索用户的源。QQ 音乐没有公开的用户搜索
	// (musicu 各 search_type 的 body.user.list 恒为空, 2026-12 实测), 不放进来。
	userSearchSourceNames = []string{"netease"}
	// cookieSourceNames 是设置页会为它渲染一张登录卡的源。
	//
	// 2026-11 去掉 qq_wx:它全程只是 qq 的别名(canonicalCookieSource 把
	// qq_wx/qq_mobile/qq_connect 全部折成 qq),没有任何登录流程会写出这个 key,
	// 读的也是同一份 qq cookie —— 于是界面上出现两张时间完全一致的 QQ 卡
	// (「QQ音乐 · 强凭证」与「QQ音乐 · 微信入口」),用户看着像重复或不同账号。
	// 别名识别能力保留在 canonicalCookieSource 里(老部署若真存过 qq_wx 仍能读),
	// 这里只是不再为它单独出一张卡。
	cookieSourceNames    = []string{"netease", "qq", "kugou", "kuwo", "migu", "bilibili", "soda"}
	providerDescriptions = map[string]string{
		"apple": "Apple Music", "bilibili": "Bilibili", "fivesing": "5sing",
		"fma": "Free Music Archive (CC)", "internetarchive": "Internet Archive",
		"jamendo": "Jamendo (CC)", "joox": "JOOX", "kugou": "酷狗音乐",
		"kuwo": "酷我音乐", "migu": "咪咕音乐", "netease": "网易云音乐",
		"qianqian": "千千音乐", "qq": "QQ音乐", "soda": "汽水音乐",
	}
)

func collectionProviderSupports(source string) bool {
	source = strings.TrimSpace(source)
	return slices.Contains(collectionProviderNames, source)
}

func providerCollections(source string, request bridge.CollectionRequest) (bridge.CollectionResponse, error) {
	client, err := getProviderBridgeClient()
	if err != nil {
		return bridge.CollectionResponse{}, err
	}
	request.Source = strings.TrimSpace(source)
	request.Cookie = cookieForSource(source)
	return client.Collections(context.Background(), request)
}

func GetSearchFunc(source string) SearchFunc {
	source = strings.TrimSpace(source)
	if !providerBridgeSupports(source) {
		return nil
	}
	return func(keyword string) ([]model.Track, error) {
		return searchProviderSongs(source, keyword, cookieForSource(source))
	}
}

func GetLyricSearchFunc(source string) SearchFunc {
	source = strings.TrimSpace(source)
	// 歌词搜索原本只走 qq,因其搜歌接口原生支持按歌词片段检索(search_type=7);当时快照
	// 客户端在有无凭据下都返回 0 首且耗时 215s,整条链路失效,才临时扩到 netease/kuwo/migu
	// 只按标题/歌手兜底。QQ 现由 Melodex 自有实现接管(provider_bridge/qq_source.py),
	// 实测 search_type=7 对歌词片段精准命中(「故事的小黄花」→ 晴天/周杰伦、
	// 「天青色等烟雨」→ 青花瓷/周杰伦),因此恢复走原生片段检索,其余源作为补充。
	//
	// 网易同样恢复了**真**歌词检索(provider_bridge/netease_source.py): 走网易自己的
	// /api/search/get/web type=1006, 匿名即可命中(实测「都 是勇敢的」→ 孤勇者/陈奕迅原唱
	// 第 1 名), 带管理员网易 cookie 时付费曲也能拿到地址(实测 52MB/1676k flac), 全程 ~1s。
	// 这一点很重要: QQ 的会员凭证一旦失效, 歌词片段搜索本来会整体不可用, 网易这一路能兜住。
	// kuwo/migu 仍按标题/歌手兜底(快照没有歌词检索能力)。
	switch source {
	case "qq":
		return func(keyword string) ([]model.Track, error) {
			return searchProviderSongsWithType(source, keyword, cookieForSource(source), providerSearchTypeLyric)
		}
	case "netease":
		return func(keyword string) ([]model.Track, error) {
			return searchProviderSongsWithType(source, keyword, cookieForSource(source), providerSearchTypeLyric)
		}
	case "kuwo", "migu":
		return GetSearchFunc(source)
	default:
		return nil
	}
}

func GetAlbumSearchFunc(source string) SearchPlaylistFunc {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func(keyword string) ([]model.RemoteCollection, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "search_album", Keyword: keyword})
		return response.Collections, err
	}
}

func GetPlaylistSearchFunc(source string) SearchPlaylistFunc {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func(keyword string) ([]model.RemoteCollection, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "search_playlist", Keyword: keyword})
		return response.Collections, err
	}
}

func GetAlbumDetailFunc(source string) func(string) ([]model.Track, error) {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func(id string) ([]model.Track, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "album", ID: id})
		return response.Songs, err
	}
}

func GetPlaylistDetailFunc(source string) func(string) ([]model.Track, error) {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func(id string) ([]model.Track, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "playlist", ID: id})
		return response.Songs, err
	}
}

func GetRecommendFunc(source string) func() ([]model.RemoteCollection, error) {
	source = strings.TrimSpace(source)
	if !slices.Contains(recommendProviderNames, source) {
		return nil
	}
	return func() ([]model.RemoteCollection, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "recommend"})
		return response.Collections, err
	}
}

func GetPlaylistCategoriesFunc(source string) PlaylistCategoriesFunc {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func() ([]model.RemoteCategory, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "categories"})
		return response.Categories, err
	}
}

func GetCategoryPlaylistsFunc(source string) CategoryPlaylistsFunc {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func(categoryID string, page, limit int) ([]model.RemoteCollection, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{
			Action: "category", CategoryID: categoryID, Page: page, Limit: limit,
		})
		return response.Collections, err
	}
}

func GetQRLoginCreateFunc(source string) QRLoginCreateFunc {
	if !qrLoginSourceSupported(source) {
		return nil
	}
	return func() (*model.LoginChallenge, error) {
		client, err := getProviderBridgeClient()
		if err != nil {
			return nil, err
		}
		return client.QRCreate(context.Background(), bridge.QRCreateRequest{Source: source})
	}
}

func GetQRLoginCheckFunc(source string) QRLoginCheckFunc {
	if !qrLoginSourceSupported(source) {
		return nil
	}
	return func(key string) (*model.LoginResult, error) {
		client, err := getProviderBridgeClient()
		if err != nil {
			return nil, err
		}
		return client.QRCheck(context.Background(), bridge.QRCheckRequest{Source: source, Key: key})
	}
}

// QR 扫码登录的源。netease 用网易自己的 unikey 轮询; qq 用 ptlogin2 扫码 + QQ 互联强凭证
// (provider_bridge/qq_login.py); bilibili 用 passport 二维码协议
// (provider_bridge/bilibili_login.py)。QQ 的扫码在 2026-08 的来源脱钩重构里丢过一次,
// 别再从名单里摘掉 —— 摘掉时界面上的"扫码"按钮会直接消失。
var qrLoginSourceNames = []string{"netease", "qq", "bilibili"}

func qrLoginSourceSupported(source string) bool {
	return slices.Contains(qrLoginSourceNames, strings.TrimSpace(source))
}

func GetQRLoginSourceNames() []string { return slices.Clone(qrLoginSourceNames) }
func GetCookieSourceNames() []string  { return slices.Clone(cookieSourceNames) }

func GetUserPlaylistsFunc(source string) UserPlaylistsFunc {
	source = strings.TrimSpace(source)
	if !slices.Contains(userLibrarySourceNames, source) {
		return nil
	}
	return func(page, limit int) ([]model.RemoteCollection, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "user_playlists", Page: page, Limit: limit})
		return response.Collections, err
	}
}

// GetUserProfilePlaylistsFunc 查看指定用户公开的歌单。
//
// 2026-12 实测: 网易 /api/user/playlist?uid=<他人> 匿名(只带设备 cookie)即可返回,
// QQ fcg_user_created_diss?hostuin=<他人> 同样匿名可用(对方隐藏歌单时上游回
// code=4000 check privacy error)。所以这条能力不要求"先登录对方账号"。
func GetUserProfilePlaylistsFunc(source string) UserProfilePlaylistsFunc {
	source = strings.TrimSpace(source)
	if !slices.Contains(userLibrarySourceNames, source) {
		return nil
	}
	return func(userID string, page, limit int) ([]model.RemoteCollection, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{
			Action: "user_playlists", UserID: strings.TrimSpace(userID), Page: page, Limit: limit,
		})
		return response.Collections, err
	}
}

func GetUserSearchFunc(source string) UserSearchFunc {
	source = strings.TrimSpace(source)
	if !slices.Contains(userSearchSourceNames, source) {
		return nil
	}
	return func(keyword string) ([]model.RemoteUser, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{
			Action: "search_user", Keyword: strings.TrimSpace(keyword),
		})
		return response.Users, err
	}
}

func GetUserSearchSourceNames() []string { return slices.Clone(userSearchSourceNames) }

func GetUserPlaylistSourceNames() []string { return slices.Clone(userLibrarySourceNames) }
func GetRecommendSourceNames() []string    { return slices.Clone(recommendProviderNames) }

func GetDownloadFunc(source string) func(*model.Track) (string, error) {
	source = strings.TrimSpace(source)
	if !providerBridgeSupports(source) {
		return nil
	}
	return func(track *model.Track) (string, error) { return providerDownloadURL(source, track) }
}

func GetLyricFunc(source string) func(*model.Track) (string, error) {
	source = strings.TrimSpace(source)
	if !providerBridgeSupports(source) {
		return nil
	}
	return func(track *model.Track) (string, error) { return providerLyrics(source, track) }
}

func GetParseFunc(string) func(string) (*model.Track, error) { return nil }

// SuggestTerm 是一条搜索补全词条。
type SuggestTerm struct {
	Kind   string
	Name   string
	Detail string
}

// SuggestTimeoutCap 是补全请求的硬超时上限。
//
// 补全是"边打字边发"的接口,用户对它的耐心是**几百毫秒**级,与搜索的几十秒完全不是一个量级。
// 上游(Q Q smartbox / 网易 suggest)实测通常 100~300ms,这里给 2.5s 已经很宽松;
// 一旦超时立刻降级到本地(搜索历史 + 结果缓存),绝不让人对着输入框等一下秒。
var SuggestTimeoutCap = 2500 * time.Millisecond

// SuggestSongs 取搜索联想词。
//
// 失败一律返回 error,由 web 层决定降级方案 —— 这里不吞错,也不返回半成品。
func SuggestSongs(keyword string, limit int) ([]SuggestTerm, error) {
	keyword = strings.TrimSpace(keyword)
	if keyword == "" {
		return []SuggestTerm{}, nil
	}
	client, err := getProviderBridgeClient()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), SuggestTimeoutCap)
	defer cancel()
	response, err := client.Suggest(ctx, bridge.SuggestRequest{Keyword: keyword, Limit: limit})
	if err != nil {
		return nil, err
	}
	terms := make([]SuggestTerm, 0, len(response.Terms))
	for _, term := range response.Terms {
		name := strings.TrimSpace(term.Name)
		if name == "" {
			continue
		}
		terms = append(terms, SuggestTerm{
			Kind:   strings.TrimSpace(term.Kind),
			Name:   name,
			Detail: strings.TrimSpace(term.Detail),
		})
	}
	return terms, nil
}

func GetParsePlaylistFunc(source string) func(string) (*model.RemoteCollection, []model.Track, error) {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func(link string) (*model.RemoteCollection, []model.Track, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "parse_playlist", Link: link})
		return response.Collection, response.Songs, err
	}
}

func GetParseAlbumFunc(source string) func(string) (*model.RemoteCollection, []model.Track, error) {
	if !collectionProviderSupports(source) {
		return nil
	}
	return func(link string) (*model.RemoteCollection, []model.Track, error) {
		response, err := providerCollections(source, bridge.CollectionRequest{Action: "parse_album", Link: link})
		return response.Collection, response.Songs, err
	}
}

func GetAllSourceNames() []string              { return slices.Clone(allProviderNames) }
func GetPlaylistSourceNames() []string         { return slices.Clone(collectionProviderNames) }
func GetAlbumSourceNames() []string            { return slices.Clone(collectionProviderNames) }
func GetPlaylistCategorySourceNames() []string { return slices.Clone(collectionProviderNames) }
func GetDefaultSourceNames() []string          { return slices.Clone(defaultProviderNames) }
func GetLyricSearchSourceNames() []string {
	// qq 原生支持按歌词片段检索,放首位;其余源不匹配歌词内容,只按标题/歌手兜底。
	return []string{"qq", "netease", "kuwo", "migu"}
}

func GetSourceDescription(source string) string {
	if description := providerDescriptions[strings.TrimSpace(source)]; description != "" {
		return description
	}
	return "未知音乐源"
}

type providerDomainRule struct {
	provider string
	domains  []string
}

var providerDomainRules = []providerDomainRule{
	{provider: "netease", domains: []string{"163.com"}},
	{provider: "qq", domains: []string{"qq.com"}},
	{provider: "fivesing", domains: []string{"5sing.com"}},
	{provider: "kugou", domains: []string{"kugou.com"}},
	{provider: "kuwo", domains: []string{"kuwo.cn"}},
	{provider: "migu", domains: []string{"migu.cn"}},
	{provider: "joox", domains: []string{"joox.com"}},
	{provider: "bilibili", domains: []string{"bilibili.com", "b23.tv"}},
	{provider: "soda", domains: []string{"douyin.com", "qishui.com"}},
	{provider: "qianqian", domains: []string{"91q.com"}},
	{provider: "jamendo", domains: []string{"jamendo.com"}},
	{provider: "apple", domains: []string{"music.apple.com", "itunes.apple.com"}},
	// fma / internetarchive: sidecar 原生实现的合法 CC / 公有领域源。
	{provider: "fma", domains: []string{"freemusicarchive.org"}},
	{provider: "internetarchive", domains: []string{"archive.org"}},
}

func DetectSource(link string) string {
	host := sourceLinkHostname(link)
	for _, rule := range providerDomainRules {
		for _, domain := range rule.domains {
			if host == domain || strings.HasSuffix(host, "."+domain) {
				return rule.provider
			}
		}
	}
	return ""
}

func sourceLinkHostname(link string) string {
	link = strings.TrimSpace(link)
	if link == "" {
		return ""
	}
	if !strings.Contains(link, "://") {
		link = "https://" + strings.TrimPrefix(link, "//")
	}
	parsed, err := url.Parse(link)
	if err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
}

var originalLinkPatterns = map[string]map[string]string{
	"netease":  {"album": "https://music.163.com/#/album?id=%s", "playlist": "https://music.163.com/#/playlist?id=%s", "song": "https://music.163.com/#/song?id=%s"},
	"qq":       {"album": "https://y.qq.com/n/ryqq/albumDetail/%s", "playlist": "https://y.qq.com/n/ryqq/playlist/%s", "song": "https://y.qq.com/n/ryqq/songDetail/%s"},
	"kugou":    {"album": "https://www.kugou.com/album/%s.html", "playlist": "https://www.kugou.com/yy/special/single/%s.html", "song": "https://www.kugou.com/song/#hash=%s"},
	"kuwo":     {"album": "http://www.kuwo.cn/album_detail/%s", "playlist": "http://www.kuwo.cn/playlist_detail/%s", "song": "http://www.kuwo.cn/play_detail/%s"},
	"migu":     {"album": "https://music.migu.cn/v3/music/album/%s", "playlist": "https://music.migu.cn/v5/#/playlist?playlistId=%s&playlistType=ordinary", "song": "https://music.migu.cn/v3/music/song/%s"},
	"jamendo":  {"album": "https://www.jamendo.com/album/%s", "playlist": "https://www.jamendo.com/playlist/%s", "song": "https://www.jamendo.com/track/%s"},
	"joox":     {"album": "https://www.joox.com/hk/album/%s", "playlist": "https://www.joox.com/hk/playlist/%s", "song": "https://www.joox.com/hk/single/%s"},
	"qianqian": {"album": "https://music.91q.com/album/%s", "playlist": "https://music.91q.com/songlist/%s", "song": "https://music.91q.com/song/%s"},
	"soda":     {"album": "https://www.qishui.com/share/album?album_id=%s", "playlist": "https://www.qishui.com/playlist/%s"},
	"apple":    {"album": "https://music.apple.com/album/%s", "playlist": "https://music.apple.com/playlist/%s", "song": "https://music.apple.com/song/%s"},
}

func GetOriginalLink(source, id, contentType string) string {
	source = strings.TrimSpace(source)
	id = strings.TrimSpace(id)
	contentType = strings.TrimSpace(contentType)
	if source == "qq" && strings.HasPrefix(id, "profile:") {
		return "https://y.qq.com/n/ryqq/profile"
	}
	if source == "kugou" && contentType == "playlist" && strings.HasPrefix(id, "cloudlist:") {
		return ""
	}
	if source == "bilibili" {
		return "https://www.bilibili.com/video/" + id
	}
	if source == "fma" {
		// fma 的歌曲 id 就是曲目页 URL(取址必须回到页面解析 fileUrl)。
		if contentType == "song" && strings.HasPrefix(id, "https://freemusicarchive.org/") {
			return id
		}
		return ""
	}
	if source == "internetarchive" && contentType == "song" {
		// id = identifier/文件名; 条目详情页只取 identifier。
		identifier, _, _ := strings.Cut(id, "/")
		if identifier == "" {
			return ""
		}
		return "https://archive.org/details/" + identifier
	}
	if source == "fivesing" {
		if contentType == "playlist" {
			return "http://5sing.kugou.com/dj/" + id + ".html"
		}
		if strings.Contains(id, "/") {
			return "http://5sing.kugou.com/" + id + ".html"
		}
		return ""
	}
	patterns := originalLinkPatterns[source]
	pattern := patterns[contentType]
	if pattern == "" {
		return ""
	}
	return strings.Replace(pattern, "%s", id, 1)
}
