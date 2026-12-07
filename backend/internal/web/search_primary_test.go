package web

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

// TestConcurrentKeywordSearchReturnsWhenPrimarySourcesFinish 锁住 2026-09 这次提速的关键行为。
//
// 背景(实测 limit=20): QQ 1.7s(慢时 8.4s)、网易原生 ~1s, 而 qianqian 18.7s / kugou 25.2s /
// kuwo 83.7s / migu 114.9s。旧实现"一律等到预算耗尽"—— 60s 预算下每次搜索都实打实等满一分钟,
// 而慢源本来也回不来。现在改成: 主力源(qq/netease)齐了就立刻返回, 慢源赶上才算。
// 这个测试让慢源挂住 10s, 断言整次搜索仍在 3s 内返回, 且慢源的结果不会混进来。
func TestConcurrentKeywordSearchReturnsWhenPrimarySourcesFinish(t *testing.T) {
	var mu sync.Mutex
	sawSlowSource := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Source string `json:"source"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Source == "kugou" {
			mu.Lock()
			sawSlowSource = true
			mu.Unlock()
			time.Sleep(10 * time.Second)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		tracks := []map[string]any{}
		if body.Source == "qq" || body.Source == "netease" {
			tracks = append(tracks, map[string]any{
				"id": body.Source + "-1", "name": "晴天", "artist": "周杰伦", "source": body.Source,
				"url": "https://example.invalid/a.mp3", "ext": "mp3", "duration": 269, "size": 1024,
			})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"songs": tracks})
	}))
	defer server.Close()
	// 每个测试用独立的 httptest URL, provider 客户端按 URL 缓存, 不需要额外重置状态。
	t.Setenv("MUSIC_DL_PROVIDER_URL", server.URL)

	start := time.Now()
	songs, _, pending := concurrentKeywordSearchDetailed(
		"周杰伦 晴天", "song", []string{"qq", "netease", "kugou"}, 12*time.Second, true,
	)
	elapsed := time.Since(start)

	if elapsed >= 3*time.Second {
		t.Fatalf("主力源齐了却等了 %s, 说明还在等慢源", elapsed)
	}
	if len(songs) != 2 {
		t.Fatalf("songs = %d, want 2 (只应有 qq 与 netease 的结果)", len(songs))
	}
	// 没等到的源必须报进 pending: 前端凭它自动补拉, 后台凭它补齐缓存写进去。
	if len(pending) != 1 || pending[0] != "kugou" {
		t.Fatalf("pending = %v, want [kugou]", pending)
	}
	sources := map[string]bool{}
	for _, song := range songs {
		sources[song.Source] = true
	}
	if !sources["qq"] || !sources["netease"] {
		t.Fatalf("主力源结果缺失: %#v", sources)
	}
	if sources["kugou"] {
		t.Fatal("慢源还没返回, 不该有它的结果")
	}

	// 慢源的 goroutine 仍在跑(结果会被丢弃), 这里确认它确实被发起过 —— 否则测试可能是在
	// "压根没请求慢源"的情况下通过, 那样就测不到真实行为。
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		seen := sawSlowSource
		mu.Unlock()
		if seen {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("慢源请求没有发出, 测试前提不成立")
}

// TestConcurrentKeywordSearchWaitsForAllSourcesWithoutPrimarySources 用户把主力源都排除时
// (例如只选酷我+咪咕)没有"早退"依据, 必须等齐所选源(仍在预算内), 不能第一个返回就收工。
func TestConcurrentKeywordSearchWaitsForAllSourcesWithoutPrimarySources(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Source string `json:"source"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		// 第二个源故意慢一点, 用来区分"等齐"与"第一个就返回"。
		if body.Source == "qianqian" {
			time.Sleep(400 * time.Millisecond)
		}
		tracks := []map[string]any{{
			"id": body.Source + "-1", "name": "晴天", "artist": "周杰伦", "source": body.Source,
			"url": "https://example.invalid/a.mp3", "ext": "mp3", "duration": 269, "size": 1024,
		}}
		_ = json.NewEncoder(w).Encode(map[string]any{"songs": tracks})
	}))
	defer server.Close()
	t.Setenv("MUSIC_DL_PROVIDER_URL", server.URL)
	t.Setenv("MUSIC_DL_SEARCH_SOURCE_BUDGET", "10s")

	songs, _ := concurrentKeywordSearch("晴天", "song", []string{"kuwo", "qianqian"})
	if len(songs) != 2 {
		t.Fatalf("songs = %d, want 2 (两个源都必须等到)", len(songs))
	}
}

// TestConcurrentKeywordSearchReturnsAtPrimarySoftDeadline 锁住"单源抖动不该拖住整次搜索"。
//
// 现场事故(2026-10): 用户搜「亲爱的，热爱的」等了 5s。日志显示网易 1.6s 就回来了, 而 QQ
// 那次抖到 4.19s —— 因为返回条件是"等齐 qq+netease", 快源早已就绪也必须干等慢源。
// 软超时(2.5s)保证: 慢源拉长尾时先返回已有结果, 未到的源进 pending 由后台补齐。
func TestConcurrentKeywordSearchReturnsAtPrimarySoftDeadline(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Source string `json:"source"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Source == "qq" {
			// 模拟 QQ 偶发长尾(实测 3.5~4.2s), 但必须比预算(12s)短很多。
			time.Sleep(4 * time.Second)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		tracks := []map[string]any{{
			"id": body.Source + "-1", "name": "晴天", "artist": "周杰伦", "source": body.Source,
			"url": "https://example.invalid/a.mp3", "ext": "mp3", "duration": 269, "size": 1024,
		}}
		_ = json.NewEncoder(w).Encode(map[string]any{"songs": tracks})
	}))
	defer server.Close()
	t.Setenv("MUSIC_DL_PROVIDER_URL", server.URL)

	start := time.Now()
	songs, _, pending := concurrentKeywordSearchDetailed(
		"亲爱的，热爱的", "song", []string{"qq", "netease"}, 12*time.Second, true,
	)
	elapsed := time.Since(start)

	if elapsed >= 3500*time.Millisecond {
		t.Fatalf("软超时未生效: 等了 %s(应该 ~2.5s 返回, 而不是等满 QQ 的 4s)", elapsed)
	}
	if elapsed < searchPrimarySoftDeadline-time.Second {
		t.Fatalf("过早返回(%s): 正常情况应等齐主力源", elapsed)
	}
	if len(songs) != 1 || songs[0].Source != "netease" {
		t.Fatalf("songs = %+v, want 只有已就绪的 netease", songs)
	}
	if len(pending) != 1 || pending[0] != "qq" {
		t.Fatalf("pending = %v, want [qq] —— 没等到的源必须能被后台补齐", pending)
	}
}

// 慢源在软超时之前就回来时, 仍应"等齐就返回", 不受软超时影响。
func TestConcurrentKeywordSearchStillWaitsWithinSoftDeadline(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Source string `json:"source"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Source == "qq" {
			time.Sleep(600 * time.Millisecond)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		tracks := []map[string]any{{
			"id": body.Source + "-1", "name": "晴天", "artist": "周杰伦", "source": body.Source,
			"url": "https://example.invalid/a.mp3", "ext": "mp3", "duration": 269, "size": 1024,
		}}
		_ = json.NewEncoder(w).Encode(map[string]any{"songs": tracks})
	}))
	defer server.Close()
	t.Setenv("MUSIC_DL_PROVIDER_URL", server.URL)

	start := time.Now()
	songs, _, pending := concurrentKeywordSearchDetailed(
		"晴天", "song", []string{"qq", "netease"}, 12*time.Second, true,
	)
	elapsed := time.Since(start)

	if len(songs) != 2 {
		t.Fatalf("songs = %d, want 2(两个主力源都应等到)", len(songs))
	}
	if len(pending) != 0 {
		t.Fatalf("pending = %v, want 空", pending)
	}
	if elapsed >= searchPrimarySoftDeadline {
		t.Fatalf("耗时 %s 不该碰到软超时", elapsed)
	}
}

// TestPlaylistKeywordSearchUsesCollectionEndpoint 锁住「找歌页重新接上歌单搜索」的后端契约。
//
// 2026-12 用户报「需要一个查找歌单的功能」: 后端 type=playlist 一直可用, 但前端从未调用。
// 前端接线之前, 后端这一条链路本身必须被证明是通的 ——
//   · type=playlist 走 /v1/collections 的 search_playlist 动作(不是 /v1/search);
//   · 返回的每张歌单都会被回填请求源(卡片/封面/详情都靠它);
//   · 歌曲列表保持为空(这是歌单搜索, 不该混入歌曲)。
func TestPlaylistKeywordSearchUsesCollectionEndpoint(t *testing.T) {
	var mu sync.Mutex
	var gotAction, gotKeyword string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/collections" {
			t.Errorf("unexpected provider request: %s %s", r.Method, r.URL.Path)
			return
		}
		var body struct {
			Action  string `json:"action"`
			Keyword string `json:"keyword"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		gotAction, gotKeyword = body.Action, body.Keyword
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"collections": []map[string]any{
			{"id": "pl-1", "name": "晴天歌单", "creator": "tester", "track_count": 20, "cover": "https://example.invalid/c.jpg"},
		}})
	}))
	defer server.Close()
	t.Setenv("MUSIC_DL_PROVIDER_URL", server.URL)

	result := searchKeywordAtSource("晴天", "playlist", "qq")

	mu.Lock()
	action, keyword := gotAction, gotKeyword
	mu.Unlock()
	if action != "search_playlist" {
		t.Fatalf("collection action = %q, want search_playlist", action)
	}
	if keyword != "晴天" {
		t.Fatalf("collection keyword = %q", keyword)
	}
	if len(result.songs) != 0 {
		t.Fatalf("playlist search returned %d songs, want 0", len(result.songs))
	}
	if len(result.collections) != 1 {
		t.Fatalf("collections = %d, want 1", len(result.collections))
	}
	collection := result.collections[0]
	if collection.ID != "pl-1" || collection.Name != "晴天歌单" || collection.TrackCount != 20 {
		t.Fatalf("unexpected collection: %#v", collection)
	}
	if collection.Source != "qq" {
		t.Fatalf("collection source = %q, want qq", collection.Source)
	}
}

// TestJSONPlaylistSearchReturnsPlaylists 走真实 HTTP 路由, 锁住前端实际调用的接口形状。
//
// 只测 searchKeywordAtSource 不够: 前端请求的是 /api/v1/search?type=playlist,
// 中间还隔着默认源选择、响应字段名、缓存与鉴权路由。这里用伪 sidecar 直接打接口,
// 断言 JSON 里确实是 playlists(不是 songs), 且每张歌单带上了源。
func TestJSONPlaylistSearchReturnsPlaylists(t *testing.T) {
	setupUserTestDB(t)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/collections" {
			t.Errorf("unexpected provider request: %s %s", r.Method, r.URL.Path)
			return
		}
		var body struct {
			Source  string `json:"source"`
			Action  string `json:"action"`
			Keyword string `json:"keyword"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Action != "search_playlist" || body.Keyword != "qingtian" {
			t.Errorf("collection request = %#v, want search_playlist/qingtian", body)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"collections": []map[string]any{
			{"id": body.Source + "-pl", "name": body.Source + " 歌单", "creator": "tester", "track_count": 12},
		}})
	}))
	defer server.Close()
	t.Setenv("MUSIC_DL_PROVIDER_URL", server.URL)

	gin.SetMode(gin.TestMode)
	router := gin.New()
	RegisterJSONAPIRoutes(router, StartOptions{DisableAuth: true})
	// 只选两个主力源: 两者都返回即早退, 不产生后台补齐 goroutine(避免测试清理时竞态)。
	req := httptest.NewRequest(http.MethodGet, "/api/v1/search?q=qingtian&type=playlist&sources=qq&sources=netease&skip_warm=1", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("search status=%d body=%s", rec.Code, rec.Body.String())
	}

	var resp jsonSearchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode search response: %v body=%s", err, rec.Body.String())
	}
	if resp.Type != "playlist" {
		t.Fatalf("response type = %q, want playlist", resp.Type)
	}
	if len(resp.Songs) != 0 {
		t.Fatalf("playlist search returned %d songs, want 0", len(resp.Songs))
	}
	if len(resp.Playlists) != 2 {
		t.Fatalf("playlists = %d, want 2: %#v", len(resp.Playlists), resp.Playlists)
	}
	sources := map[string]bool{}
	for _, collection := range resp.Playlists {
		sources[collection.Source] = true
		if collection.Name == "" || collection.ID == "" {
			t.Fatalf("playlist missing id/name: %#v", collection)
		}
	}
	if !sources["qq"] || !sources["netease"] {
		t.Fatalf("playlist sources = %v, want qq+netease", sources)
	}
}
