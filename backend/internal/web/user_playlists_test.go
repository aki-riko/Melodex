package web

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
	"github.com/gin-gonic/gin"
)

// TestUserPlaylistsRouteReturnsTabs 验证 /api/v1/user_playlists 按源返回 tabs,
// 且拉取失败(如未登录)的源落到 tab.Error,不影响其他源。
func TestUserPlaylistsRouteReturnsTabs(t *testing.T) {
	setupUserTestDB(t)

	origFunc := userPlaylistsFuncProvider
	origNames := userPlaylistSourceNamesGetter
	t.Cleanup(func() {
		userPlaylistsFuncProvider = origFunc
		userPlaylistSourceNamesGetter = origNames
	})

	userPlaylistSourceNamesGetter = func() []string { return []string{"netease", "qq"} }
	userPlaylistsFuncProvider = func(source string) core.UserPlaylistsFunc {
		switch source {
		case "netease":
			return func(page, limit int) ([]model.RemoteCollection, error) {
				return []model.RemoteCollection{
					{ID: "pl-1", Name: "我喜欢的音乐", TrackCount: 42, Creator: "me"},
				}, nil
			}
		case "qq":
			// 模拟未登录:GetUserPlaylists 返回错误。
			return func(page, limit int) ([]model.RemoteCollection, error) {
				return nil, fmt.Errorf("qq user playlists require cookie")
			}
		default:
			return nil
		}
	}

	gin.SetMode(gin.TestMode)
	r := gin.New()
	RegisterJSONAPIRoutes(r, StartOptions{DisableAuth: true})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/user_playlists", nil)
	req.Header.Set("Accept", "application/json")
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d, want 200, body=%s", rec.Code, rec.Body.String())
	}

	var resp jsonPlaylistTabsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v, body=%s", err, rec.Body.String())
	}
	if len(resp.Tabs) != 2 {
		t.Fatalf("tabs len=%d, want 2", len(resp.Tabs))
	}

	byServer := map[string]jsonPlaylistTab{}
	for _, tab := range resp.Tabs {
		byServer[tab.Source] = tab
	}

	netease, ok := byServer["netease"]
	if !ok {
		t.Fatalf("missing netease tab")
	}
	if netease.Error != "" {
		t.Fatalf("netease tab error=%q, want empty", netease.Error)
	}
	if len(netease.Playlists) != 1 || netease.Playlists[0].ID != "pl-1" {
		t.Fatalf("netease playlists=%+v, want 1 with id pl-1", netease.Playlists)
	}
	if netease.Playlists[0].Source != "netease" {
		t.Fatalf("netease playlist source=%q, want netease", netease.Playlists[0].Source)
	}

	qq, ok := byServer["qq"]
	if !ok {
		t.Fatalf("missing qq tab")
	}
	if qq.Error == "" {
		t.Fatalf("qq tab error empty, want cookie error")
	}
	if len(qq.Playlists) != 0 {
		t.Fatalf("qq playlists len=%d, want 0", len(qq.Playlists))
	}
}

// TestUserPlaylistsRouteWithUIDUsesProfileProvider 验证带 uid 时走「他人歌单」
// provider,而不是「我的歌单」provider,且规范化后的 uid 回显给前端。
func TestUserPlaylistsRouteWithUIDUsesProfileProvider(t *testing.T) {
	setupUserTestDB(t)

	origFunc := userPlaylistsFuncProvider
	origProfile := userProfilePlaylistsFuncProvider
	origNames := userPlaylistSourceNamesGetter
	t.Cleanup(func() {
		userPlaylistsFuncProvider = origFunc
		userProfilePlaylistsFuncProvider = origProfile
		userPlaylistSourceNamesGetter = origNames
	})

	userPlaylistSourceNamesGetter = func() []string { return []string{"netease"} }
	userPlaylistsFuncProvider = func(string) core.UserPlaylistsFunc {
		t.Fatalf("带 uid 的请求不得走「我的歌单」provider")
		return nil
	}
	var calls []string
	userProfilePlaylistsFuncProvider = func(source string) core.UserProfilePlaylistsFunc {
		return func(userID string, page, limit int) ([]model.RemoteCollection, error) {
			calls = append(calls, fmt.Sprintf("%s|%s|%d|%d", source, userID, page, limit))
			return []model.RemoteCollection{
				{ID: "other-1", Name: "TA的歌单", TrackCount: 12, Creator: "某人"},
			}, nil
		}
	}

	gin.SetMode(gin.TestMode)
	r := gin.New()
	RegisterJSONAPIRoutes(r, StartOptions{DisableAuth: true})

	rec := httptest.NewRecorder()
	// 用带 hash 的主页链接,顺带验证 handler 会做规范化。
	req := httptest.NewRequest(
		http.MethodGet,
		"/api/v1/user_playlists?sources=netease&uid="+url.QueryEscape("https://music.163.com/#/user/home?id=639943"),
		nil,
	)
	req.Header.Set("Accept", "application/json")
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d, want 200, body=%s", rec.Code, rec.Body.String())
	}
	var resp jsonPlaylistTabsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v, body=%s", err, rec.Body.String())
	}
	if resp.UID != "639943" {
		t.Fatalf("resp.uid=%q, want 639943(规范化后的数字 ID 必须回显)", resp.UID)
	}
	if len(resp.Tabs) != 1 || len(resp.Tabs[0].Playlists) != 1 || resp.Tabs[0].Playlists[0].ID != "other-1" {
		t.Fatalf("tabs=%+v, want one netease tab with other-1", resp.Tabs)
	}
	if len(calls) != 1 || calls[0] != "netease|639943|1|50" {
		t.Fatalf("profile provider calls=%v, want [netease|639943|1|50]", calls)
	}
}

func TestUserPlaylistsRouteRejectsInvalidUID(t *testing.T) {
	setupUserTestDB(t)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	RegisterJSONAPIRoutes(r, StartOptions{DisableAuth: true})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/user_playlists?uid=not-a-user", nil)
	req.Header.Set("Accept", "application/json")
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400, body=%s", rec.Code, rec.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal: %v, body=%s", err, rec.Body.String())
	}
	if body["error"] == "" {
		t.Fatalf("400 必须带可读 error, body=%s", rec.Body.String())
	}
}

// TestUserSearchRouteReturnsCandidates 验证按昵称搜用户会走对应 provider,
// 并把候选(数字 user_id + 昵称)原样返回给前端。
func TestUserSearchRouteReturnsCandidates(t *testing.T) {
	setupUserTestDB(t)
	orig := userSearchFuncProvider
	t.Cleanup(func() { userSearchFuncProvider = orig })

	var calls []string
	userSearchFuncProvider = func(source string) core.UserSearchFunc {
		return func(keyword string) ([]model.RemoteUser, error) {
			calls = append(calls, source+"|"+keyword)
			return []model.RemoteUser{
				{UserID: "470170473", Nickname: "伤心的律师", Avatar: "http://avatar", PlaylistCount: 25},
			}, nil
		}
	}

	gin.SetMode(gin.TestMode)
	r := gin.New()
	RegisterJSONAPIRoutes(r, StartOptions{DisableAuth: true})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(
		http.MethodGet,
		"/api/v1/user_search?source=netease&keyword="+url.QueryEscape("伤心的律师"),
		nil,
	)
	req.Header.Set("Accept", "application/json")
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d, want 200, body=%s", rec.Code, rec.Body.String())
	}
	var body struct {
		Users []model.RemoteUser `json:"users"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal: %v, body=%s", err, rec.Body.String())
	}
	if len(body.Users) != 1 || body.Users[0].UserID != "470170473" || body.Users[0].Nickname != "伤心的律师" {
		t.Fatalf("users=%+v, want one 470170473/伤心的律师", body.Users)
	}
	if len(calls) != 1 || calls[0] != "netease|伤心的律师" {
		t.Fatalf("provider calls=%v, want [netease|伤心的律师]", calls)
	}
}

// TestUserSearchRouteRejectsUnsupportedSource 验证 QQ(没有公开用户搜索)返回
// 可读的 400,而不是让前端一直转圈或落一个空列表。
func TestUserSearchRouteRejectsUnsupportedSource(t *testing.T) {
	setupUserTestDB(t)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	RegisterJSONAPIRoutes(r, StartOptions{DisableAuth: true})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/user_search?source=qq&keyword=test", nil)
	req.Header.Set("Accept", "application/json")
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400, body=%s", rec.Code, rec.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal: %v, body=%s", err, rec.Body.String())
	}
	if body["error"] == "" {
		t.Fatalf("400 必须带可读 error, body=%s", rec.Body.String())
	}
}

// TestUserPlaylistsRouteRequiresLogin 验证非桌面模式下匿名访问被 401 拦截。
func TestUserPlaylistsRouteRequiresLogin(t *testing.T) {
	setupUserTestDB(t)
	if _, err := createUser("root", "rootpass1", RoleAdmin); err != nil {
		t.Fatalf("create root: %v", err)
	}

	gin.SetMode(gin.TestMode)
	r := gin.New()
	RegisterJSONAPIRoutes(r, StartOptions{})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/user_playlists", nil)
	req.Header.Set("Accept", "application/json")
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous status=%d, want 401, body=%s", rec.Code, rec.Body.String())
	}
}
