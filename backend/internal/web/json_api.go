package web

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
	"github.com/gin-gonic/gin"
)

// RegisterJSONAPIRoutes 注册供 React 前端使用的纯 JSON 接口,挂在 /api/v1 下。
// /music 仅保留下载、媒体、歌单等兼容接口,不再提供旧 HTML 页面。
//
// 安全模型:健康检查与登录/setup/register 公开;搜索/歌单/专辑/推荐等读接口默认要求登录。
// 改写状态的敏感接口(扫码登录写 cookie、清除 cookie)挂到管理员鉴权之后。
// RegisterJSONAPIRoutes 只做路由装配 —— 各 handler 的实现见 json_api_handlers.go。
//
// 2026-11 全库扫描拆分:原来 7 个 handler 以匿名闭包内联在这个函数里,
// 单函数 128~221 行、既装配路由又藏业务逻辑,且没有一个 handler 能单独测试。
// 现在这里每一行都是"路径 → handler"的声明,读起来能一眼看全 API 面。
func RegisterJSONAPIRoutes(r *gin.Engine, opts StartOptions) {
	api := r.Group("/api/v1")

	api.GET("/healthz", jsonHealthHandler)

	// 账号鉴权接口(登录/登出/注册/初始化/当前用户)。见 auth_api.go。
	registerAuthAPIRoutes(api, opts)

	userSecure := api.Group("")
	if opts.DisableAuth {
		userSecure.Use(desktopUserMiddleware())
	} else {
		userSecure.Use(authRequired())
	}

	userSecure.GET("/sources", jsonSourcesHandler)

	// 桌面端音频播放票据:让 Qt 原生播放器直连音频流,不再经 Python 搬运媒体字节。
	// 票据只绑定一条 GET /music/download?stream=1 查询,不可转作下载或写操作。
	userSecure.POST("/playback_ticket", jsonPlaybackTicketHandler)

	// 搜索会放大到所有上游音源,加 per-IP 限流(30 次/分钟)防滥用。
	userSecure.GET("/search", rateLimitMiddleware(searchRateLimiter), jsonSearchHandler)
	userSecure.DELETE("/search_cache", jsonSearchCacheDeleteHandler)
	userSecure.GET("/search_suggestions", jsonSearchSuggestionsHandler)
	userSecure.GET("/recognize/status", jsonRecognitionStatusHandler)
	userSecure.POST("/recognize", rateLimitMiddleware(recognitionRateLimiter), jsonRecognizeAudioHandler)

	// 歌单/专辑详情共用 serveSongListDetail(两者只差 provider 与缓存 namespace)。
	userSecure.GET("/playlist", jsonPlaylistDetailHandler)
	userSecure.GET("/album", jsonAlbumDetailHandler)
	userSecure.GET("/recommend", jsonRecommendHandler)
	userSecure.GET("/user_playlists", jsonUserPlaylistsHandler)
	// 按昵称搜平台用户,用于把昵称换成数字用户 ID(仅网易有公开用户搜索)。
	userSecure.GET("/user_search", jsonUserSearchHandler)
	userSecure.GET("/playlist_categories", jsonPlaylistCategoriesHandler)
	userSecure.GET("/category_playlists", jsonCategoryPlaylistsHandler)
	userSecure.GET("/qr_login/sources", jsonQRLoginSourcesHandler)

	// Cookie 与二维码登录管理是管理员独占(平台会员 cookie 全局共享,见隔离决策)。
	// DisableAuth(桌面/本机模式)时注入本地管理员用户放行。
	adminSecure := api.Group("")
	if opts.DisableAuth {
		adminSecure.Use(desktopUserMiddleware())
	} else {
		adminSecure.Use(authRequired(), adminRequired())
	}
	registerLoginAndCookieRoutes(adminSecure)

	// 用户管理(增删用户/改角色/重置密码/开放注册开关)同为管理员独占。
	registerAdminUserRoutes(adminSecure)
}

// registerLoginAndCookieRoutes 注册二维码登录与 Cookie 管理。
// 这些接口会改写登录态或读取登录状态,必须在鉴权之后(由调用方决定是否套 authRequired)。
func registerLoginAndCookieRoutes(api *gin.RouterGroup) {

	api.POST("/qr_login/:source", startProviderLogin)
	api.GET("/qr_login/:source", pollProviderLogin)

	// 读取已保存的 cookie(仅返回各源是否已登录,不回显 cookie 明文)
	api.GET("/cookies", func(c *gin.Context) {
		all := core.CM.GetAll()
		status := map[string]bool{}
		details := map[string]core.CookieStatusDetail{}
		verify := strings.TrimSpace(c.Query("verify")) == "1"
		detailCache := map[string]core.CookieStatusDetail{}

		statusFor := func(source string) core.CookieStatusDetail {
			cookieSource := canonicalCookieProvider(source)
			if detail, ok := detailCache[cookieSource]; ok {
				detail.Source = source
				return detail
			}
			detail := core.BuildCookieStatusDetail(cookieSource, all[cookieSource], verify)
			detailCache[cookieSource] = detail
			detail.Source = source
			return detail
		}

		for src, v := range all {
			detail := core.BuildCookieStatusDetail(src, v, verify)
			status[src] = detail.Saved
			details[src] = detail
		}
		for _, src := range core.GetCookieSourceNames() {
			detail := statusFor(src)
			status[src] = detail.Saved
			details[src] = detail
		}
		c.JSON(200, gin.H{"logged_in": status, "details": details})
	})

	// 清除某源 cookie(退出登录)。SetAll 对空值执行删除(见 core.CookieManager.SetAll)。
	api.DELETE("/cookies/:source", func(c *gin.Context) {
		source := strings.TrimSpace(c.Param("source"))
		core.CM.SetAll(map[string]string{canonicalCookieProvider(source): ""})
		core.CM.Save()
		c.JSON(200, gin.H{"status": "ok"})
	})

	// 手动填入某源 cookie(扫码拿不到完整鉴权字段时,如 QQ 音乐的 qm_keyst,
	// 可从对应平台网页版登录后抠出完整 cookie 粘贴)。
	api.POST("/cookies/:source", func(c *gin.Context) {
		source := strings.TrimSpace(c.Param("source"))
		var req struct {
			Cookie string `json:"cookie"`
		}
		if c.ShouldBindJSON(&req) != nil || strings.TrimSpace(req.Cookie) == "" {
			c.JSON(400, gin.H{"error": "cookie 不能为空"})
			return
		}
		core.CM.SetAll(map[string]string{canonicalCookieProvider(source): strings.TrimSpace(req.Cookie)})
		core.CM.Save()
		c.JSON(200, gin.H{"status": "ok"})
	})
}

// jsonSearchSongResult 在 model.Track 基础上附带前端友好的展示字段。
type jsonSearchResponse struct {
	Songs       []model.Track            `json:"songs"`
	Playlists   []model.RemoteCollection `json:"playlists"`
	Type        string                   `json:"type"`
	Keyword     string                   `json:"keyword"`
	ExactArtist string                   `json:"exact_artist,omitempty"`
	Sources     []string                 `json:"sources"`
	// PendingSources 是这次还没等到的慢源(实测 kuwo 83.7s / migu 114.9s / kugou 25.2s /
	// qianqian 18.7s)。它们的结果由后台补齐任务写进搜索缓存, 前端拿到这个字段会自动再拉
	// 一次(直到为空), 所以慢源照样"参与搜索", 只是晚几十秒到 —— 而不是让第一次响应急一分钟。
	PendingSources []string `json:"pending_sources,omitempty"`
	Error          string   `json:"error,omitempty"`
	cachedResponseMeta
}

type jsonSongListResponse struct {
	Songs  []model.Track `json:"songs"`
	Type   string        `json:"type"`
	Source string        `json:"source"`
	Link   string        `json:"link"`
	Error  string        `json:"error,omitempty"`
	cachedResponseMeta
}

type jsonPlaylistTabsResponse struct {
	Tabs []jsonPlaylistTab `json:"tabs"`
	// UID 是 user_playlists 接口实际使用的数字用户 ID(输入可能是主页链接,
	// 回显规范化结果, 前端横幅才不会把整条链接当成"用户 ID"显示)。
	UID string `json:"uid,omitempty"`
	cachedResponseMeta
}

type jsonPlaylistTab struct {
	Source     string                   `json:"source"`
	SourceName string                   `json:"source_name"`
	Playlists  []model.RemoteCollection `json:"playlists"`
	Error      string                   `json:"error,omitempty"`
}

type jsonPlaylistCategoriesResponse struct {
	Sources []jsonPlaylistCategorySource `json:"sources"`
	cachedResponseMeta
}

type jsonPlaylistCategorySource struct {
	Source     string                 `json:"source"`
	SourceName string                 `json:"source_name"`
	Categories []model.RemoteCategory `json:"categories"`
	Error      string                 `json:"error,omitempty"`
}

type jsonPlaylistListResponse struct {
	Playlists []model.RemoteCollection `json:"playlists"`
	Source    string                   `json:"source"`
	Error     string                   `json:"error,omitempty"`
	// Page / HasMore / PageSize 用于前端无限滚动。
	// HasMore 的判定不能靠"本页是否满额"以外的东西:上游不告诉我们总数,
	// 只能以"本页返回条数 == 请求条数"推断"可能还有下一页"。
	// 代价是最后恰好多出一页空结果时会多请求一次 —— 前端遇到空页即停止,可接受。
	Page     int  `json:"page,omitempty"`
	PageSize int  `json:"page_size,omitempty"`
	HasMore  bool `json:"has_more"`
	cachedResponseMeta
}

// jsonSearchHandler 复用 core 的并发多源搜索逻辑,返回结构化 JSON
// (对应原 music.go 的 /music/search,但用 c.JSON 替代 renderIndex 的 HTML 片段)。
func jsonSearchHandler(c *gin.Context) {
	// 多源搜索要等上游(预算就有 60s), 必须先把写截止时间推后, 否则预算到点准备写响应时
	// 连接已被全局 30s 写超时关掉, 客户端只会拿到 0 字节 / 代理 502。
	extendWriteDeadline(c, searchWriteTimeout)
	request := jsonSearchRequestFromContext(c)
	keyword, searchType := request.Keyword, request.Type
	exactArtist, sources := request.ExactArtist, request.Sources
	skipWarm := request.SkipWarm

	if len(sources) == 0 {
		sources = defaultSourcesForSearchType(searchType)
	}

	resp := jsonSearchResponse{
		Songs:       []model.Track{},
		Playlists:   []model.RemoteCollection{},
		Type:        searchType,
		Keyword:     keyword,
		ExactArtist: exactArtist,
		Sources:     sources,
	}

	if keyword == "" {
		resp.Error = "搜索关键词不能为空"
		c.JSON(400, resp)
		return
	}

	// 链接解析模式(粘贴歌曲/歌单/专辑链接)
	if strings.HasPrefix(keyword, "http") {
		songs, playlists, finalType, errMsg := parseLinkSearch(keyword, searchType)
		resp.Songs = songs
		resp.Playlists = playlists
		resp.Type = finalType
		resp.Error = errMsg
		if !skipWarm && isTrackSearchType(resp.Type) && len(resp.Songs) > 0 {
			warmQualityCache(resp.Songs, 6)
		}
		if errMsg != "" {
			c.JSON(200, resp)
			return
		}
	} else {
		// 关键词搜索:先查结果缓存(含完整元数据),命中直接返回。
		cacheKey := searchCacheKey(searchType, keyword, exactArtist, sources)
		if entry, ok := getSearchCacheEntry(cacheKey); ok {
			// entry.Response.PendingSources 已由 getSearchCacheEntry 按"内存里的在跑任务"填好,
			// 不是缓存行里那份可能早已过期的快照(见 searchCacheEntry.PendingSources 说明)。
			cached := entry.Response
			cached.cachedResponseMeta = cachedResponseMeta{
				Cached:     true,
				Refreshing: !entry.Fresh || entry.Refreshing,
				CachedAt:   &entry.CreatedAt,
			}
			applyCollectionSourcePreference(&cached)
			// 会员偏好**不能写进缓存**:缓存全局共享、有效期 24h,而用户随时会扫码登录/退出。
			// 每次响应按"当前"凭据重排一次,才符合"我现在有会员,所以这些排前面"的直觉。
			// 与 applyCollectionSourcePreference 完全同一个理由。
			applySongPlayabilityPreference(&cached)
			recordSearchHistory(currentUserID(c), keyword, cached.Type)
			if !entry.Fresh {
				refreshSearchCacheAsync(cacheKey, searchType, keyword, exactArtist, sources, !skipWarm)
			}
			if !skipWarm && isTrackSearchType(cached.Type) && len(cached.Songs) > 0 {
				warmQualityCache(cached.Songs, 6)
			}
			c.JSON(200, cached)
			return
		}

		resp = buildKeywordSearchResponse(keyword, searchType, exactArtist, sources)

		// 写缓存(排序/过滤后的最终结果)+ 记搜索历史。
		// 注意顺序:先写缓存(纯相关性),再施加会员偏好给本次响应 —— 别把偏好写进缓存。
		putCachedSearch(cacheKey, resp)
		applySongPlayabilityPreference(&resp)
		// 慢源没等到: 后台补齐后覆盖缓存, 前端会凭 pending_sources 自动再拉一次。
		if len(resp.PendingSources) > 0 {
			completeSearchCacheAsync(cacheKey, keyword, searchType, exactArtist, resp.Sources, resp.PendingSources)
		}
		recordSearchHistory(currentUserID(c), keyword, resp.Type)
		if !skipWarm && isTrackSearchType(resp.Type) && len(resp.Songs) > 0 {
			warmQualityCache(resp.Songs, 6)
		}
		c.JSON(200, resp)
		return
	}

	c.JSON(200, resp)
}

type categoryPlaylistsRequest struct {
	Source     string
	CategoryID string
	Page       int
}

// categoryPlaylistsMaxPage 是分类歌单翻页的硬上限,防止有人构造 page=999999 打穿上游。
const categoryPlaylistsMaxPage = 40

// categoryPlaylistsPageSize 是每页条数。前端无限滚动按页追加。
const categoryPlaylistsPageSize = 30

func categoryPlaylistsRequestFromContext(c *gin.Context) categoryPlaylistsRequest {
	page, _ := strconv.Atoi(strings.TrimSpace(c.Query("page")))
	if page < 1 {
		page = 1
	}
	if page > categoryPlaylistsMaxPage {
		page = categoryPlaylistsMaxPage
	}
	return categoryPlaylistsRequest{
		Source:     strings.TrimSpace(c.Query("source")),
		CategoryID: strings.TrimSpace(c.Query("category_id")),
		Page:       page,
	}
}

type jsonSearchRequest struct {
	Keyword     string
	Type        string
	ExactArtist string
	Sources     []string
	SkipWarm    bool
}

func jsonSearchRequestFromContext(c *gin.Context) jsonSearchRequest {
	skipWarm, _ := strconv.ParseBool(c.DefaultQuery("skip_warm", "false"))
	return jsonSearchRequest{
		Keyword:     strings.TrimSpace(c.Query("q")),
		Type:        c.DefaultQuery("type", "song"),
		ExactArtist: strings.TrimSpace(c.Query("exact_artist")),
		Sources:     c.QueryArray("sources"),
		SkipWarm:    skipWarm,
	}
}

func jsonSearchCacheDeleteHandler(c *gin.Context) {
	keyword := strings.TrimSpace(c.Query("q"))
	if keyword == "" {
		c.JSON(400, gin.H{"error": "搜索关键词不能为空"})
		return
	}
	if strings.HasPrefix(keyword, "http") {
		c.JSON(200, gin.H{"deleted": 0})
		return
	}

	exactArtist := strings.TrimSpace(c.Query("exact_artist"))
	requestedSources := c.QueryArray("sources")
	types := c.QueryArray("type")
	if len(types) == 0 {
		types = []string{"song"}
	}

	var deleted int64
	seen := make(map[string]struct{}, len(types))
	for _, rawType := range types {
		searchType := strings.TrimSpace(rawType)
		if searchType == "" {
			continue
		}
		sources := append([]string(nil), requestedSources...)
		if len(sources) == 0 {
			sources = defaultSourcesForSearchType(searchType)
		}
		key := searchCacheKey(searchType, keyword, exactArtist, sources)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		n, err := deleteCachedSearchKey(key)
		if err != nil {
			respondInternalError(c, "清除搜索缓存失败", err)
			return
		}
		deleted += n
	}

	c.JSON(200, gin.H{"deleted": deleted})
}

var searchCacheRefreshInFlight sync.Map
var searchCompletionInFlight sync.Map

const searchBackgroundConcurrencyDefault = 1

var searchBackgroundLimiter = struct {
	sync.Mutex
	cond   *sync.Cond
	active int
}{}

func searchBackgroundConcurrency() int {
	return envPositiveInt("MUSIC_DL_SEARCH_BACKGROUND_CONCURRENCY", searchBackgroundConcurrencyDefault)
}

// acquireSearchBackgroundSlot limits all cache-refresh/completion fan-outs.
// A single stale-cache refresh can launch one request per source and each
// provider request can create its own worker pool; allowing twenty refreshes
// at once exhausts the long-lived Python sidecar's allocator.
func acquireSearchBackgroundSlot() {
	searchBackgroundLimiter.Lock()
	if searchBackgroundLimiter.cond == nil {
		searchBackgroundLimiter.cond = sync.NewCond(&searchBackgroundLimiter.Mutex)
	}
	for searchBackgroundLimiter.active >= searchBackgroundConcurrency() {
		searchBackgroundLimiter.cond.Wait()
	}
	searchBackgroundLimiter.active++
	searchBackgroundLimiter.Unlock()
}

func releaseSearchBackgroundSlot() {
	searchBackgroundLimiter.Lock()
	if searchBackgroundLimiter.active > 0 {
		searchBackgroundLimiter.active--
	}
	if searchBackgroundLimiter.cond != nil {
		searchBackgroundLimiter.cond.Broadcast()
	}
	searchBackgroundLimiter.Unlock()
}

func isTrackSearchType(searchType string) bool {
	return searchType == "song" || searchType == "lyric"
}

func buildKeywordSearchResponse(keyword, searchType, exactArtist string, sources []string) jsonSearchResponse {
	return buildKeywordSearchResponseWithBudget(keyword, searchType, exactArtist, sources, searchSourceBudget(), true)
}

// buildKeywordSearchResponseWithBudget 是 buildKeywordSearchResponse 的显式预算版本。
// 后台补齐任务用 earlyReturnOnPrimary=false + 更长的预算, 一次把慢源也等齐。
func buildKeywordSearchResponseWithBudget(
	keyword, searchType, exactArtist string,
	sources []string,
	budget time.Duration,
	earlyReturnOnPrimary bool,
) jsonSearchResponse {
	resp := jsonSearchResponse{
		Songs:       []model.Track{},
		Playlists:   []model.RemoteCollection{},
		Type:        searchType,
		Keyword:     keyword,
		ExactArtist: exactArtist,
		Sources:     append([]string(nil), sources...),
	}

	songs, playlists, pending := concurrentKeywordSearchDetailed(
		keyword, searchType, sources, budget, earlyReturnOnPrimary,
	)
	resp.Songs = songs
	resp.Playlists = playlists
	resp.PendingSources = pending

	// 原唱标记补全(只标"原唱", 不标"翻唱", 详见 search_original.go)。
	//
	// 放在排序之前是有意的:这份结果要写进全局搜索缓存, 标记必须在落库前就补齐,
	// 否则 24h 内所有命中缓存的用户都拿不到徽章。
	// 排序时会用到它: 歌名与查询词完全相等的原唱进「原唱置顶层」排最前
	// (见 originalTopLayerName, 只认歌名与查询词完全相等或为其最长整词前缀的原唱)。
	if isTrackSearchType(resp.Type) && len(resp.Songs) > 0 {
		if annotated := annotateOriginals(resp.Songs, annotateOriginalLookupFunc); annotated > 0 {
			log.Printf("[search] %s %q: annotated %d original(s) via %s lookup",
				resp.Type, keyword, annotated, originalLookupSource)
		}
		// 同名不同歌只保留主版本的原唱标记(见 search_original_same_title.go)。
		// 必须在写进搜索缓存之前收敛, 否则命中的用户会拿到未收敛的徽章。
		if pruned := pruneSameTitleOriginals(resp.Songs, keyword); pruned > 0 {
			log.Printf("[search] %s %q: hid %d non-canonical same-title original mark(s)",
				resp.Type, keyword, pruned)
		}
	}
	if resp.Type == "song" && keyword != "" && len(resp.Songs) > 0 {
		// 综合排序(与 Subsonic search3 一致):原唱置顶层 + 相关性 + 上游名次 − 翻唱降权。
		// ★ 这里**不**加会员偏好:buildKeywordSearchResponse 的结果会写进全局搜索缓存
		//   (24h、跨用户共享),而会员凭据随时会变 —— 带偏好的顺序一旦落库就固化了。
		//   会员偏好只在响应阶段按当前凭据施加,见 applySongPlayabilityPreference。
		sortSongsByRelevance(resp.Songs, keyword)
	}
	if isTrackSearchType(resp.Type) && exactArtist != "" && len(resp.Songs) > 0 {
		resp.Songs = filterSongsByExactArtist(resp.Songs, exactArtist)
	}
	applyCollectionSourcePreference(&resp)
	return resp
}

// completeSearchCacheAsync 在后台把本次没等到的慢源补齐, 完成后覆盖搜索缓存。
//
// 为什么需要它: kuwo 83.7s / migu 114.9s / kugou 25.2s / qianqian 18.7s(limit=20 实测)——
// 前台等它们会让每次搜索都拖到一分钟, 但直接丢掉又等于这几个源"不参与搜索"。折中办法是前台
// 先返回主力源结果(pending_sources 里告诉前端还差哪些源), 后台继续把慢源跑完写进 24h 搜索
// 缓存; 前端拿到 pending_sources 后会自动再拉一次, 于是慢源照样进结果, 只是晚几十秒到。
func completeSearchCacheAsync(cacheKey, keyword, searchType, exactArtist string, sources, pending []string) {
	if cacheKey == "" || len(pending) == 0 {
		return
	}
	// 登记的不只是"有没有在跑", 还有**具体在等哪些源** —— 缓存命中时要用它如实回答
	// "还有哪几个源没回来"。这份名单只存在于内存, 任务一结束就删掉(见 search_cache.go
	// 里 searchCacheEntry.PendingSources 的说明)。
	if _, loaded := searchCompletionInFlight.LoadOrStore(cacheKey, append([]string(nil), pending...)); loaded {
		return
	}
	budget := searchCompleteBudget()
	go func() {
		defer searchCompletionInFlight.Delete(cacheKey)
		acquireSearchBackgroundSlot()
		defer releaseSearchBackgroundSlot()
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[search] %s %q: background completion panicked: %v", searchType, keyword, r)
			}
		}()
		started := time.Now()
		resp := buildKeywordSearchResponseWithBudget(keyword, searchType, exactArtist, sources, budget, false)
		if len(resp.Songs) == 0 && len(resp.Playlists) == 0 {
			log.Printf("[search] %s %q: background completion produced nothing (pending=%v)", searchType, keyword, pending)
			return
		}
		resp.PendingSources = nil
		putCachedSearch(cacheKey, resp)
		log.Printf(
			"[search] %s %q: background completion stored %d songs / %d playlists in %s (was pending=%v)",
			searchType, keyword, len(resp.Songs), len(resp.Playlists),
			time.Since(started).Round(time.Millisecond), pending,
		)
	}()
}

// applyCollectionSourcePreference 让已保存平台凭据的歌单/专辑优先展示。
// 搜索缓存全局共享且有效期较长，因此每次响应（包括缓存命中）都按当前凭据重新排序；
// 同一凭据分组内按请求源顺序排列，同一来源内部保留上游原始名次。
//
// 歌单与专辑共用同一套排序：多源并发返回是**按到达顺序**追加的，若不重排，
// 同一关键词两次搜索的卡片顺序会随网络抖动变化；带凭据的源优先也符合
// "我登录了 QQ，就先看 QQ 的歌单"的直觉。
func applyCollectionSourcePreference(resp *jsonSearchResponse) {
	if resp == nil || (resp.Type != "album" && resp.Type != "playlist") || len(resp.Playlists) < 2 {
		return
	}
	prioritizeCollectionsBySource(resp.Playlists, resp.Sources, core.CM.GetAll())
}

// applySongPlayabilityPreference 按**当前**平台凭据给歌曲结果排会员偏好。
//
// 与 applyCollectionSourcePreference 同一个理由:搜索缓存全局共享且有效期长(24h),
// 但用户随时会扫码登录/退出会员。因此缓存里存的是"纯相关性顺序",
// 每次响应（含缓存命中）都按当下的凭据重新排一遍。
//
// 顺序语义见 sortSongsByPlayabilityThenRelevance:可播等级优先,层内仍是相关性。
func applySongPlayabilityPreference(resp *jsonSearchResponse) {
	if resp == nil || resp.Type != "song" || len(resp.Songs) < 2 {
		return
	}
	keyword := strings.TrimSpace(resp.Keyword)
	if keyword == "" {
		return
	}
	sortSongsByPlayabilityThenRelevance(resp.Songs, keyword, core.CM.GetAll())
}

func prioritizeCollectionsBySource(collections []model.RemoteCollection, sources []string, cookies map[string]string) {
	if len(collections) < 2 {
		return
	}

	sourceOrder := make(map[string]int, len(sources))
	for index, source := range sources {
		if _, exists := sourceOrder[source]; !exists {
			sourceOrder[source] = index
		}
	}
	unknownSourceRank := len(sources)

	sort.SliceStable(collections, func(i, j int) bool {
		leftSource := strings.TrimSpace(collections[i].Source)
		rightSource := strings.TrimSpace(collections[j].Source)
		leftCredentialed := strings.TrimSpace(cookies[leftSource]) != ""
		rightCredentialed := strings.TrimSpace(cookies[rightSource]) != ""
		if leftCredentialed != rightCredentialed {
			return leftCredentialed
		}

		leftRank, ok := sourceOrder[leftSource]
		if !ok {
			leftRank = unknownSourceRank
		}
		rightRank, ok := sourceOrder[rightSource]
		if !ok {
			rightRank = unknownSourceRank
		}
		return leftRank < rightRank
	})
}

func refreshSearchCacheAsync(key, searchType, keyword, exactArtist string, sources []string, warmQuality bool) {
	if strings.TrimSpace(key) == "" || strings.TrimSpace(keyword) == "" {
		return
	}
	if _, loaded := searchCacheRefreshInFlight.LoadOrStore(key, struct{}{}); loaded {
		return
	}
	go func() {
		defer searchCacheRefreshInFlight.Delete(key)
		acquireSearchBackgroundSlot()
		defer releaseSearchBackgroundSlot()
		resp := buildKeywordSearchResponse(keyword, searchType, exactArtist, sources)
		putCachedSearch(key, resp)
		if warmQuality && isTrackSearchType(resp.Type) && len(resp.Songs) > 0 {
			warmQualityCache(resp.Songs, 6)
		}
	}()
}

func buildSongListDetailResponse(contentType, id, src string) jsonSongListResponse {
	resp := jsonSongListResponse{
		Songs:  []model.Track{},
		Type:   contentType,
		Source: src,
		Link:   core.GetOriginalLink(src, id, contentType),
	}
	var fn func(string) ([]model.Track, error)
	if contentType == "album" {
		fn = core.GetAlbumDetailFunc(src)
	} else {
		fn = core.GetPlaylistDetailFunc(src)
	}
	if fn == nil {
		resp.Error = fmt.Sprintf("该源不支持查看%s详情", contentType)
		return resp
	}
	songs, err := fn(id)
	if songs == nil {
		songs = []model.Track{}
	}
	for i := range songs {
		if strings.TrimSpace(songs[i].Source) == "" {
			songs[i].Source = src
		}
	}
	// 平台的歌单/专辑详情的返回里**没有**副歌字段, 而这里的歌用户点开就会播,
	// 进度条上要有标记就得在这里补(2026-11)。与其它展示入口共用同一套限流路径:
	// 网易一次批量、酷我串行 ≤5 首、每源独立超时, 拿不到就静默降级。
	chorusPoints := fillChorusForTracks(trackChorusIdentities(songs))
	for i := range songs {
		point, ok := chorusPoints[chorusSourceKey(songs[i].Source, songs[i].ID)]
		if !ok || !point.Valid() {
			continue
		}
		if songs[i].Extra == nil {
			songs[i].Extra = make(map[string]string, 2)
		}
		applyChorusToExtraMap(songs[i].Extra, point)
	}
	resp.Songs = songs
	if err != nil {
		if contentType == "album" {
			resp.Error = fmt.Sprintf("获取专辑失败: %v", err)
		} else {
			resp.Error = fmt.Sprintf("获取歌单失败: %v", err)
		}
	}
	return resp
}

func buildRecommendResponse(sources []string) jsonPlaylistTabsResponse {
	return jsonPlaylistTabsResponse{Tabs: loadPlaylistTabsJSON(sources, func(src string) ([]model.RemoteCollection, error) {
		fn := core.GetRecommendFunc(src)
		if fn == nil {
			return nil, fmt.Errorf("该源不支持推荐歌单")
		}
		return fn()
	})}
}

func buildPlaylistCategoriesResponse(sources []string) jsonPlaylistCategoriesResponse {
	result := []jsonPlaylistCategorySource{}
	for _, src := range sources {
		fn := core.GetPlaylistCategoriesFunc(src)
		if fn == nil {
			continue
		}
		cats, err := fn()
		entry := jsonPlaylistCategorySource{
			Source:     src,
			SourceName: core.GetSourceDescription(src),
			Categories: cats,
		}
		if entry.Categories == nil {
			entry.Categories = []model.RemoteCategory{}
		}
		if err != nil {
			entry.Error = err.Error()
		}
		result = append(result, entry)
	}
	return jsonPlaylistCategoriesResponse{Sources: result}
}

// categoryPlaylistsFunc 是可替换的 provider 钩子(仅为测试;生产用 core 的实现)。
// 与 userPlaylistsFuncProvider 的写法保持一致。
var categoryPlaylistsFunc = core.GetCategoryPlaylistsFunc

func buildCategoryPlaylistsResponse(source, categoryID string, page int) jsonPlaylistListResponse {
	// 先收敛 page 再回显:否则调用方传 0/负数时,响应里的 page 会原样回显非法值,
	// 前端用它算"下一页"就会错乱。
	if page < 1 {
		page = 1
	}
	if page > categoryPlaylistsMaxPage {
		page = categoryPlaylistsMaxPage
	}
	resp := jsonPlaylistListResponse{
		Playlists: []model.RemoteCollection{},
		Source:    source,
		Page:      page,
		PageSize:  categoryPlaylistsPageSize,
	}
	fn := categoryPlaylistsFunc(source)
	if fn == nil {
		resp.Error = "该源不支持歌单分类"
		return resp
	}
	playlists, err := fn(categoryID, page, categoryPlaylistsPageSize)
	if playlists == nil {
		playlists = []model.RemoteCollection{}
	}
	for i := range playlists {
		playlists[i].Source = source
	}
	resp.Playlists = playlists
	// 满页才认为还有下一页;不满页说明已到底。
	resp.HasMore = len(playlists) >= categoryPlaylistsPageSize && page < categoryPlaylistsMaxPage
	if err != nil {
		resp.Error = fmt.Sprintf("获取分类歌单失败: %v", err)
	}
	return resp
}

// searchSourceBudget 是一次多源搜索最多愿意等的时间。
//
// 单个上游源可能病态地慢,而 concurrentKeywordSearch 过去会等齐所有源,于是整个
// 扇出被最慢的那个源拖到 provider 客户端的 2 分钟硬超时。这里给扇出一个预算:
// 预算内到齐的源全部采用,迟到的源本次丢弃(其 goroutine 仍会自行结束),
// 用部分结果换取可预期的响应时间。
//
// 默认值按真实测量选取(容器内 limit=20 并发实测,关键词「浮夸」):
//
//	soda      0.7s songs=0    apple     2.1s HTTP 502
//	qianqian 11.9s songs=0    kugou    26.7s songs=3
//	migu     53.8s songs=14   kuwo     86.5s songs=20
//	netease 103.9s songs=11   qq      215.0s songs=0
//
// 前台预算默认 12s: 实测主力源 qq(1.7~8.4s)与网易原生(~1s)足够在 1~2s 内返回, 而
// qianqian 18.7s / kugou 25.2s / kuwo 83.7s / migu 114.9s —— 等它们只会把每次搜索拖到一分钟,
// 所以前台不等(见 concurrentKeywordSearchDetailed), 它们的结果由后台补齐任务写进缓存。
// 可用 MUSIC_DL_SEARCH_SOURCE_BUDGET 改(如 "60s" 就是"宁可慢也要当前就能拿到慢源结果")。
func searchSourceBudget() time.Duration {
	return durationFromEnv("MUSIC_DL_SEARCH_SOURCE_BUDGET", searchSourceDefaultBudget)
}

const searchSourceDefaultBudget = 12 * time.Second

// searchPrimarySoftDeadline 是"主力源软超时": 等到这个时间还没齐, 就先返回已有结果,
// 没赶上的源交给后台补齐。
//
// 为什么需要它: 返回条件原本是"等齐 qq+netease"。但实测 QQ 单次搜索波动很大 ——
// 平时 0.9~1.2s, 偶发 3.5~4.2s(用户实测搜「亲爱的，热爱的」时就是 4.19s), 而网易稳定
// 在 1.0~1.6s。快源早已就绪却必须干等慢源, 用户端到端就被单个源的抖动拖到 4~5s。
// 有了软超时, 正常情况仍是"等齐就返回"(不受影响), 只有某源拉长尾时才在 2.5s 先出结果。
const searchPrimarySoftDeadline = 2500 * time.Millisecond

// searchCompleteBudget 是后台补齐任务的上限: 慢源 kuwo/migu 需要 80~115s, provider 客户端
// 另有 2 分钟硬超时, 给到 150s 就够, 再长也没意义。
func searchCompleteBudget() time.Duration {
	return durationFromEnv("MUSIC_DL_SEARCH_COMPLETE_BUDGET", 150*time.Second)
}

// searchPrimarySources 是"等到就能返回"的主力源。实测(limit=20):
// QQ 1.7s(慢时 8.4s, 有会员凭证时 20 首全可播)、网易原生 ~1s(20 首, FLAC),
// 而 qianqian 18.7s / kugou 25.2s / kuwo 83.7s / migu 114.9s —— 后面这些在 12s 预算内
// 本来就回不来(与它们无关的等待纯粹是白等: 60s 预算时每次搜索都等满整整一分钟)。
// 所以这里不再"一律等到预算耗尽", 而是等齐主力源就立刻返回; 其余源在预算内赶上就算。
var searchPrimarySources = []string{"qq", "netease"}

// concurrentKeywordSearch 前台搜索: 等齐主力源、或预算到期就返回, 未等到的源交给后台补齐。
func concurrentKeywordSearch(keyword, searchType string, sources []string) ([]model.Track, []model.RemoteCollection) {
	songs, collections, _ := concurrentKeywordSearchDetailed(keyword, searchType, sources, searchSourceBudget(), true)
	return songs, collections
}

// concurrentKeywordSearchDetailed 多源并发搜索(从 music.go 搜索闭包提炼,去掉 HTML 渲染)。
//
// 返回的 pending 是本次**没有等到**的源名 —— 前台不等它们(实测 kuwo 83.7s / migu 114.9s /
// kugou 25.2s / qianqian 18.7s, 等它们会把每次搜索拖到一分钟), 但也不能就此丢掉: 调用方会拿
// 这个名单去后台补齐并写进搜索缓存(见 completeSearchCacheAsync), 前端再自动拉一次就齐了。
//
// earlyReturnOnPrimary=true 是前台行为(等齐 searchPrimarySources 就返回);
// false 是后台补齐任务用的(等齐所有源或预算耗尽)。
//
// 关于"要不要再加单源超时 / 失败负缓存"(2026-09 评估):
//
//   - 所有源同一时刻并发起跑, "单源超时 T"与"总预算 T"基本等价(要收紧先调
//     MUSIC_DL_SEARCH_SOURCE_BUDGET);真正把等待时间砍下来的是"主力源齐了就返回"。
//   - 失败负缓存收益很低:会失败的源都失败得很快(apple 1~2s 502、soda 0.2s 空、
//     QQ 被限流时 0.16s 返回空),真正慢的 migu/kuwo 是"慢但成功",负缓存帮不到它们。
//   - 单源请求本身另有 provider 客户端 2 分钟硬超时,不会无限挂住。
func concurrentKeywordSearchDetailed(
	keyword, searchType string,
	sources []string,
	budgetDuration time.Duration,
	earlyReturnOnPrimary bool,
) ([]model.Track, []model.RemoteCollection, []string) {
	results := make(chan keywordSearchResult, len(sources))
	for _, source := range sources {
		go func(source string) { results <- searchKeywordAtSource(keyword, searchType, source) }(source)
	}
	songs := make([]model.Track, 0)
	collections := make([]model.RemoteCollection, 0)
	budget := time.NewTimer(budgetDuration)
	defer budget.Stop()
	started := time.Now()
	reported := make(map[string]bool, len(sources))
	pendingSources := func() []string {
		out := make([]string, 0, len(sources))
		for _, source := range sources {
			if !reported[source] {
				out = append(out, source)
			}
		}
		return out
	}
	collected := 0
	primaryPending := 0
	if earlyReturnOnPrimary {
		for _, source := range sources {
			if slices.Contains(searchPrimarySources, source) {
				primaryPending++
			}
		}
		// 用户如果在源选择里排除了所有主力源(例如只选酷我+咪咕), 那就没有"早退"的依据了 ——
		// 这时按老行为等齐全部所选源(仍在预算内), 免得第一个返回就把其余的丢掉。
		if primaryPending == 0 {
			primaryPending = len(sources)
		}
	} else {
		primaryPending = len(sources)
	}
	for range sources {
		var softDeadline <-chan time.Time
		var softTimer *time.Timer
		if earlyReturnOnPrimary && primaryPending > 0 {
			// 快源已就绪但慢的主力源迟迟不回时, 到点先返回, 避免被单源的抖动拖住。
			remaining := searchPrimarySoftDeadline - time.Since(started)
			if remaining <= 0 {
				remaining = time.Millisecond
			}
			softTimer = time.NewTimer(remaining)
			softDeadline = softTimer.C
		}
		select {
		case result := <-results:
			if softTimer != nil {
				softTimer.Stop()
			}
			songs = append(songs, result.songs...)
			collections = append(collections, result.collections...)
			collected++
			reported[result.source] = true
			if slices.Contains(searchPrimarySources, result.source) {
				primaryPending--
			}
			if primaryPending == 0 {
				log.Printf(
					"[search] %s %q: sources done after %s with %d/%d sources; returning",
					searchType, keyword, time.Since(started).Round(time.Millisecond), collected, len(sources),
				)
				return songs, collections, pendingSources()
			}
		case <-softDeadline:
			// 只在前台路径且还有主力源没回时才走到这里; 已收集的结果照常返回,
			// 未到的源进 pending(前端/后台补齐会再拉一次)。
			if collected == 0 {
				continue
			}
			log.Printf(
				"[search] %s %q: primary soft deadline %s reached with %d/%d sources (pending=%v); returning partial results",
				searchType, keyword, searchPrimarySoftDeadline, collected, len(sources), pendingSources(),
			)
			return songs, collections, pendingSources()
		case <-budget.C:
			if softTimer != nil {
				softTimer.Stop()
			}
			log.Printf(
				"[search] %s %q: budget %s reached with %d/%d sources; returning partial results (pending=%v)",
				searchType, keyword, budgetDuration, collected, len(sources), pendingSources(),
			)
			return songs, collections, pendingSources()
		}
	}
	return songs, collections, pendingSources()
}

type keywordSearchResult struct {
	source      string
	songs       []model.Track
	collections []model.RemoteCollection
}

func searchKeywordAtSource(keyword, searchType, source string) keywordSearchResult {
	if searchType == "playlist" {
		return keywordCollectionResult(source, keyword, core.GetPlaylistSearchFunc(source))
	}
	if searchType == "album" {
		return keywordCollectionResult(source, keyword, core.GetAlbumSearchFunc(source))
	}
	provider := core.GetSearchFunc(source)
	if searchType == "lyric" {
		provider = core.GetLyricSearchFunc(source)
	}
	if provider == nil {
		return keywordSearchResult{source: source}
	}
	tracks, err := provider(keyword)
	if err != nil {
		// 禁止静默吞异常:单源失败不该中断整次搜索,但必须留下可排查的痕迹。
		// 此前这里直接返回空,导致 sidecar 的 502(如 apple 源)在后端完全无声,
		// 只能靠翻 provider 容器日志才能发现。
		log.Printf("[search] %s source %s failed for %q: %v", searchType, source, keyword, err)
		return keywordSearchResult{source: source}
	}
	markProviderTrackRanks(tracks, source)
	if searchType == "lyric" && lyricInferOriginalEnabled() {
		tracks = augmentLyricSearchOriginals(source, tracks, searchInferredLyricOriginalCandidates)
	}
	return keywordSearchResult{source: source, songs: tracks}
}

func keywordCollectionResult(source, keyword string, provider func(string) ([]model.RemoteCollection, error)) keywordSearchResult {
	if provider == nil {
		return keywordSearchResult{source: source}
	}
	collections, err := provider(keyword)
	if err != nil {
		log.Printf("[search] collection source %s failed for %q: %v", source, keyword, err)
		return keywordSearchResult{source: source}
	}
	for index := range collections {
		collections[index].Source = source
	}
	return keywordSearchResult{source: source, collections: collections}
}

func markProviderTrackRanks(tracks []model.Track, source string) {
	for index := range tracks {
		tracks[index].Source = source
		if tracks[index].Extra == nil {
			tracks[index].Extra = map[string]string{}
		}
		tracks[index].Extra["_rank"] = strconv.Itoa(index)
	}
}

// 歌词检索的"原唱补充"搜索上限与并发度。
//
// 每补一个候选都是一次完整的**多源歌曲搜索**(实测单次 1~2s)。早先的实现在这里逐首
// **串行**调用: 一次歌词检索(关键词「牛奶面包」)返回多首带《剧名》的歌, 就串行补了
// 3 个变体, 把 type=lyric 这一路拖到 **5.22s**(同期 song 2.64s / album 0.43s),
// 而前端是并发发 song+album+lyric 三个请求, 用户感知的就是最慢那个 5s。
// 现在改为: 先本地挑出要补的查询词(去重 + 封顶), 再并行补搜, 最后按原顺序组装。
const (
	lyricAugmentMaxQueries  = 4
	lyricAugmentConcurrency = 4
)

func augmentLyricSearchOriginals(source string, songs []model.Track, searchFn func(string) ([]model.Track, error)) []model.Track {
	if len(songs) == 0 || searchFn == nil {
		return songs
	}

	// 阶段 1(纯本地): 判断哪些歌能推断出"原唱", 收集去重后的查询词。
	type augmentTarget struct {
		artist string
		title  string
		query  string
	}
	targets := make([]augmentTarget, len(songs))
	needAugment := make([]bool, len(songs))
	queryIndex := make(map[string]int, len(songs))
	queries := make([]string, 0, len(songs))
	for i, song := range songs {
		artist, title, ok := inferredOriginalFromQuotedTitle(song.Name)
		if !ok || artistMatches(song.Artist, artist) {
			continue
		}
		if len(queries) >= lyricAugmentMaxQueries {
			// 封顶后不再补: 宁可少几个推断原唱, 也不让歌词检索无限变慢。
			break
		}
		query := title + " " + artist
		index, exists := queryIndex[query]
		if !exists {
			index = len(queries)
			queryIndex[query] = index
			queries = append(queries, query)
		}
		targets[i] = augmentTarget{artist: artist, title: title, query: query}
		needAugment[i] = true
	}

	// 阶段 2(网络): 并行补搜, 不再逐首串行叠加。
	results := make([][]model.Track, len(queries))
	if len(queries) > 0 {
		var wg sync.WaitGroup
		sem := make(chan struct{}, lyricAugmentConcurrency)
		for i := range queries {
			wg.Add(1)
			go func(index int) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				found, err := searchFn(queries[index])
				if err != nil {
					return
				}
				results[index] = found
			}(i)
		}
		wg.Wait()
	}

	// 阶段 3(纯本地): 按原有顺序与去重语义组装, 行为与串行版完全一致。
	out := make([]model.Track, 0, len(songs)+len(queries))
	seen := make(map[string]struct{}, len(songs)+len(queries))
	for i, song := range songs {
		if needAugment[i] {
			target := targets[i]
			for _, candidate := range originalsFromSearch(
				source, song, target.artist, target.title, results[queryIndex[target.query]],
			) {
				appendUniqueSearchSong(&out, seen, candidate)
			}
		}
		key := songResultKey(song)
		if key != "" {
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
		}
		out = append(out, song)
	}
	return out
}

func appendUniqueSearchSong(target *[]model.Track, seen map[string]struct{}, song model.Track) bool {
	key := songResultKey(song)
	if key == "" {
		return false
	}
	if _, duplicate := seen[key]; duplicate {
		return false
	}
	seen[key] = struct{}{}
	*target = append(*target, song)
	return true
}

// lyricInferOriginalEnabled 控制歌词检索的"推断原唱"补搜, **默认关闭**。
//
// 为什么默认关掉(2026-10 实测): 这个启发式假设歌名形如"原唱歌手《歌名》"就可以反推原唱,
// 但真实数据里《》绝大多数时候装的是**别的东西**, 提取出来的是垃圾查询:
//
//	年轮《0.8X》                        -> artist="年轮", title="0.8X"     -> 搜 "0.8X 年轮"
//	凉凉 (《三生三世十里桃花》电视剧片尾曲)  -> artist="凉凉 (", title="三生三世十里桃花"
//	V.A. - 《打上花火》和《病名为爱》...      -> title="打上花火》和《病名为爱"
//
// 这些补搜必然匹配不到任何东西(结果会被原名/原唱校验过滤掉), 却要**串行**再等一次完整
// 多源搜索 —— 实测让一次歌词检索从 1.5s 变成 2.5~3s。
// 同时歌曲检索(song 类型, 前端并发发起)本来就会返回原唱: 实测搜「年轮」song 结果里
// 就是 汪苏泷/张碧晨 的原唱, 「凉凉」是 张碧晨/杨宗纬 —— 补搜的价值基本为零。
// 需要时可用 MELODEX_LYRIC_INFER_ORIGINAL=1 打开。
func lyricInferOriginalEnabled() bool {
	raw := strings.ToLower(strings.TrimSpace(os.Getenv("MELODEX_LYRIC_INFER_ORIGINAL")))
	return raw == "1" || raw == "true" || raw == "yes" || raw == "on"
}

// searchInferredLyricOriginalCandidates 为"推断原唱"补搜一次。
//
// 只查主力源(qq/netease): 目的是找同一首歌的原唱, 这两个源的曲库最全、也是最快返回的。
// 早先这里走 defaultSourcesForSearchType("song")(7 个源), 等于 4 个并发补搜 × 7 源 =
// 28 个 provider 请求, 把 kugou/kuwo/migu 这些本来就慢(20~110s)的源也拉进来陪跑,
// 还得等软超时 —— 实测一次歌词检索因此多花 1~2.5s。
func searchInferredLyricOriginalCandidates(keyword string) ([]model.Track, error) {
	songs, _ := concurrentKeywordSearch(keyword, "song", searchPrimarySources)
	return songs, nil
}

// originalsFromSearch 从补搜结果里挑出真正的原唱候选(纯本地, 不发请求)。
func originalsFromSearch(
	source string,
	song model.Track,
	artist string,
	title string,
	results []model.Track,
) []model.Track {
	if len(results) == 0 {
		return nil
	}

	out := []model.Track{}
	targetTitle := normalizeLookupText(title)
	for i, candidate := range results {
		if normalizeLookupText(candidate.Name) != targetTitle || !artistMatches(candidate.Artist, artist) {
			continue
		}
		if strings.TrimSpace(candidate.Source) == "" {
			candidate.Source = source
		}
		if candidate.Extra == nil {
			candidate.Extra = map[string]string{}
		}
		copyLyricMatchExtra(candidate.Extra, song.Extra)
		candidate.Extra["search_match"] = "lyric"
		candidate.Extra["lyric_inferred_original"] = "1"
		candidate.Extra["lyric_inferred_from"] = strings.TrimSpace(song.Name)
		candidate.Extra["_rank"] = inferredLyricOriginalRank(song, i)
		out = append(out, candidate)
	}
	return out
}

func inferredLyricOriginalRank(song model.Track, candidateRank int) string {
	rank := 0
	if song.Extra != nil {
		if parsed, err := strconv.Atoi(song.Extra["_rank"]); err == nil && parsed >= 0 {
			rank = parsed
		}
	}
	return strconv.Itoa(rank*1000 + candidateRank)
}

func copyLyricMatchExtra(dst, src map[string]string) {
	if dst == nil || src == nil {
		return
	}
	for _, key := range []string{"lyric_match", "search_match"} {
		if value := strings.TrimSpace(src[key]); value != "" {
			dst[key] = value
		}
	}
}

func inferredOriginalFromQuotedTitle(name string) (artist string, title string, ok bool) {
	name = strings.TrimSpace(name)
	start := strings.Index(name, "《")
	end := strings.LastIndex(name, "》")
	if start <= 0 || end <= start+len("《") {
		return "", "", false
	}
	// 必须**恰好只有一对**书名号。歌名里出现多对时(实测有
	// "V.A. - 《打上花火》和《病名为爱》其实是一首歌"), LastIndex 会把中间那段
	// "打上花火》和《病名为爱" 当成歌名 —— 拿它去补搜 7 个源纯属白跑(实测拖慢 2.5s),
	// 而且永远匹配不到真原唱。宁可放弃这次推断, 也不发一个必然无用的搜索。
	if strings.Count(name, "《") != 1 || strings.Count(name, "》") != 1 {
		return "", "", false
	}
	artist = strings.TrimSpace(name[:start])
	title = strings.TrimSpace(name[start+len("《") : end])
	if artist == "" || title == "" {
		return "", "", false
	}
	// 书名号之间的内容本身不该再含书名号(双保险, 防止上述垃圾标题进搜索)。
	if strings.ContainsAny(title, "《》") {
		return "", "", false
	}
	return artist, title, true
}

func artistMatches(value, target string) bool {
	targetNorm := normalizeArtistToken(target)
	if targetNorm == "" {
		return false
	}
	for _, token := range splitArtistTokens(value) {
		if normalizeArtistToken(token) == targetNorm {
			return true
		}
	}
	return false
}

func songResultKey(song model.Track) string {
	source := strings.TrimSpace(song.Source)
	id := strings.TrimSpace(song.ID)
	if id == "" && song.Extra != nil {
		id = strings.TrimSpace(song.Extra["songmid"])
	}
	if source != "" && id != "" {
		return source + "\x00" + id
	}
	name := normalizeLookupText(song.Name)
	artist := normalizeLookupText(song.Artist)
	if source == "" || name == "" || artist == "" {
		return ""
	}
	return source + "\x00" + name + "\x00" + artist
}

// parseLinkSearch 解析粘贴的链接(歌曲/歌单/专辑),返回结果与最终类型。
func parseLinkSearch(link, searchType string) ([]model.Track, []model.RemoteCollection, string, string) {
	songs := []model.Track{}
	playlists := []model.RemoteCollection{}

	src := core.DetectSource(link)
	if src == "" {
		return songs, playlists, searchType, "不支持该链接的解析，或无法识别来源"
	}

	if parseFn := core.GetParseFunc(src); parseFn != nil {
		if song, err := parseFn(link); err == nil {
			songs = append(songs, *song)
			return songs, playlists, "song", ""
		}
	}
	if parsePlaylistFn := core.GetParsePlaylistFunc(src); parsePlaylistFn != nil {
		if playlist, plSongs, err := parsePlaylistFn(link); err == nil {
			if searchType == "playlist" && playlist != nil {
				playlists = append(playlists, *playlist)
				return songs, playlists, "playlist", ""
			}
			songs = append(songs, plSongs...)
			return songs, playlists, "song", ""
		}
	}
	if parseAlbumFn := core.GetParseAlbumFunc(src); parseAlbumFn != nil {
		if album, alSongs, err := parseAlbumFn(link); err == nil {
			if searchType == "album" && album != nil {
				playlists = append(playlists, *album)
				return songs, playlists, "album", ""
			}
			songs = append(songs, alSongs...)
			return songs, playlists, "song", ""
		}
	}
	return songs, playlists, searchType, fmt.Sprintf("解析失败: 暂不支持 %s 平台的此链接类型或解析出错", src)
}

// loadPlaylistTabsJSON 按源加载歌单,整理为前端友好的分栏结构。
func loadPlaylistTabsJSON(sources []string, loader func(string) ([]model.RemoteCollection, error)) []jsonPlaylistTab {
	tabs := []jsonPlaylistTab{}
	for _, src := range sources {
		playlists, err := loader(src)
		if playlists == nil {
			playlists = []model.RemoteCollection{}
		}
		for i := range playlists {
			playlists[i].Source = src
		}
		tab := jsonPlaylistTab{
			Source:     src,
			SourceName: core.GetSourceDescription(src),
			Playlists:  playlists,
		}
		if err != nil {
			tab.Error = err.Error()
		}
		tabs = append(tabs, tab)
	}
	return tabs
}

func playlistTabsHaveItems(tabs []jsonPlaylistTab) bool {
	for _, tab := range tabs {
		if len(tab.Playlists) > 0 {
			return true
		}
	}
	return false
}

func playlistCategoriesHaveItems(sources []jsonPlaylistCategorySource) bool {
	for _, source := range sources {
		if len(source.Categories) > 0 {
			return true
		}
	}
	return false
}

// refreshAPICacheAsync 后台重算一个过期缓存条目。
//
// 收敛(2026-11 全库扫描):原来这里是一段 5 分支 switch,把"构建函数 +
// 是否值得缓存 + 是否预热音质"又复述了一遍 —— 与请求路径那 5 份样板是同一套
// 逻辑的第二份拷贝,改缓存语义要同时动两处(共 10 个位置)。
//
// 现在统一走 apiCacheSpec:各 namespace 的构建方式只在
// apiCacheSpecs() 里定义**一次**,请求路径与后台刷新共用。
func refreshAPICacheAsync(key, namespace string, args apiCacheArgs) {
	if strings.TrimSpace(key) == "" {
		return
	}
	if _, loaded := apiCacheRefreshFlight.LoadOrStore(key, struct{}{}); loaded {
		return
	}
	go func() {
		defer apiCacheRefreshFlight.Delete(key)
		build, ok := refreshBuilders()[namespace]
		if !ok {
			// 未知 namespace:不做任何事。这在正常路径不会发生(调用方都传常量),
			// 但保留显式分支,避免将来新增 namespace 时静默不刷新。
			return
		}
		// build 内部已经做了"有内容才写缓存 + 预热",与请求路径一致。
		build(key, args)
	}()
}

func refreshAPICacheRowAsync(row apiCacheRow) {
	var args apiCacheArgs
	if err := json.Unmarshal([]byte(row.Args), &args); err != nil {
		return
	}
	refreshAPICacheAsync(row.Key, row.Namespace, args)
}
