package web

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func newPlaybackDiagnosticTestRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	group := r.Group("/music")
	group.Use(func(c *gin.Context) {
		c.Set(ctxUserID, uint(7))
		c.Next()
	})
	RegisterPlaybackDiagnosticRoutes(group)
	return r
}

func TestPlaybackDiagnosticAcceptsKnownSameOriginEvent(t *testing.T) {
	r := newPlaybackDiagnosticTestRouter()
	req := httptest.NewRequest(http.MethodPost, "/music/playback_diagnostics", strings.NewReader(`{
		"event":"ended_transition","source":"qq","song_id":"song-1","next_song_id":"song-2","play_seq":"9"
	}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d, body=%s", rec.Code, http.StatusNoContent, rec.Body.String())
	}
}

func TestPlaybackDiagnosticAcceptsLifecycleObservationEvent(t *testing.T) {
	r := newPlaybackDiagnosticTestRouter()
	req := httptest.NewRequest(http.MethodPost, "/music/playback_diagnostics", strings.NewReader(`{
		"event":"playing","page_id":"page-1","bundle":"index-test.js",
		"audio_slot":"primary","active_audio_slot":"primary",
		"standby_audio_slot":"","media_session_state":"playing"
	}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d, body=%s", rec.Code, http.StatusNoContent, rec.Body.String())
	}
}

func TestPlaybackDiagnosticAcceptsMediaSessionActionObservation(t *testing.T) {
	r := newPlaybackDiagnosticTestRouter()
	req := httptest.NewRequest(http.MethodPost, "/music/playback_diagnostics", strings.NewReader(`{
		"event":"media_session_action","reason":"action=pause",
		"user_activation_supported":true,"user_activation_active":false,
		"user_activation_has_been_active":true,"page_elapsed_ms":901234
	}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d, body=%s", rec.Code, http.StatusNoContent, rec.Body.String())
	}
}

func TestPlaybackDiagnosticAcceptsMSEObservationEvent(t *testing.T) {
	r := newPlaybackDiagnosticTestRouter()
	req := httptest.NewRequest(http.MethodPost, "/music/playback_diagnostics", strings.NewReader(`{
		"event":"mse_segment_ready","source_kind":"media_source","duration":0
	}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d, body=%s", rec.Code, http.StatusNoContent, rec.Body.String())
	}
}

func TestPlaybackDiagnosticRejectsMissingXHRHeader(t *testing.T) {
	r := newPlaybackDiagnosticTestRouter()
	req := httptest.NewRequest(http.MethodPost, "/music/playback_diagnostics", strings.NewReader(`{"event":"ended_ignored"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want %d, body=%s", rec.Code, http.StatusForbidden, rec.Body.String())
	}
}

func TestPlaybackDiagnosticRejectsUnknownEvent(t *testing.T) {
	r := newPlaybackDiagnosticTestRouter()
	req := httptest.NewRequest(http.MethodPost, "/music/playback_diagnostics", strings.NewReader(`{"event":"progress"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d, body=%s", rec.Code, http.StatusBadRequest, rec.Body.String())
	}
}

// 启动耗时事件(2026-12「手机启动好久才能播放」)。
//
// 这条守的是「字段真的被收下」:ShouldBindJSON 对未知字段是静默忽略的,
// 所以只在白名单里加事件名、忘了加结构体字段时,接口照样返回 204,
// 而日志里五个字段全是 0 —— 看起来"上报成功",实际什么都没量到。
// 因此必须断言解析后的结构体,不能只看状态码。
func TestPlaybackDiagnosticAcceptsStartupTimeline(t *testing.T) {
	if _, ok := allowedPlaybackDiagnosticEvents["startup_ready"]; !ok {
		t.Fatal("startup_ready 必须在前端可上报的事件白名单里")
	}

	var decoded playbackDiagnosticRequest
	if err := json.Unmarshal([]byte(`{
		"event":"startup_ready","source":"qq","song_id":"song-1",
		"startup_js_ms":412,"startup_provider_ms":688,
		"startup_player_ready_ms":1450,"startup_play_request_ms":1900,
		"startup_first_playing_ms":2100,"startup_first_audio_ms":2360
	}`), &decoded); err != nil {
		t.Fatalf("启动计时载荷无法解析: %v", err)
	}
	if decoded.StartupJsMs != 412 || decoded.StartupProviderMs != 688 ||
		decoded.StartupPlayerReadyMs != 1450 || decoded.StartupPlayRequestMs != 1900 ||
		decoded.StartupFirstPlayingMs != 2100 ||
		decoded.StartupFirstAudioMs != 2360 {
		t.Fatalf("启动计时字段未被接收(说明 json tag 与结构体不同步): %+v", decoded)
	}
}
