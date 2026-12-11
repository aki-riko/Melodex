package web

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

func withStreamCacheRoot(t *testing.T, dir string) {
	t.Helper()
	original := streamCacheRoot
	streamCacheRoot = func() string { return dir }
	t.Cleanup(func() { streamCacheRoot = original })
}

// fakeStreamProvider 起一个假 sidecar,把所有 /v1/resolve 指向 upstreamURL。
func fakeStreamProvider(t *testing.T, upstreamURL string) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write([]byte(`{"url":"` + upstreamURL + `","ext":"flac"}`))
	}))
	t.Cleanup(server.Close)
	return server
}

// chunkedAudioUpstream 模拟“上游不支持 Range”的 CDN:永远 200、没有 Content-Length。
func chunkedAudioUpstream(t *testing.T, payload []byte, hits *int) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits != nil {
			*hits = *hits + 1
		}
		w.Header().Set("Content-Type", "audio/flac")
		w.WriteHeader(http.StatusOK)
		half := len(payload) / 2
		_, _ = w.Write(payload[:half])
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		_, _ = w.Write(payload[half:])
	}))
	t.Cleanup(server.Close)
	return server
}

func flacLikePayload(size int) []byte {
	payload := make([]byte, size)
	copy(payload, []byte("fLaC"))
	for i := 4; i < size; i++ {
		payload[i] = byte(i % 251)
	}
	return payload
}

// TestStreamCacheServesContentLengthAndRange 是这次修复的核心契约:
// 上游不给 Range/长度(200 chunked)时,播放响应必须仍然**带 Content-Length**
// 并且支持 206 分段 —— 否则 ExoPlayer 会把 FLAC 判成不可 seek,media3 的
// MediaController.seekTo 会静默丢弃所有拖动(真机 V2055A 的实测表现)。
func TestStreamCacheServesContentLengthAndRange(t *testing.T) {
	setupUserTestDB(t)
	alice, err := createUser("alice-stream-cache", "alicepass1", RoleUser)
	if err != nil {
		t.Fatalf("create alice: %v", err)
	}
	withLocalMusicDownloadDir(t, t.TempDir())
	withStreamCacheRoot(t, t.TempDir())

	payload := flacLikePayload(32 * 1024)
	hits := 0
	upstream := chunkedAudioUpstream(t, payload, &hits)
	sidecar := fakeStreamProvider(t, upstream.URL+"/audio.flac")
	t.Setenv("MUSIC_DL_PROVIDER_URL", sidecar.URL)

	router := musicRouterForUser(alice.ID, RoleUser)
	streamURL := streamURLWithExtra("cache-song-1", "netease", "缓存测试", "测试歌手", "")

	first := httptest.NewRecorder()
	router.ServeHTTP(first, httptest.NewRequest(http.MethodGet, streamURL, nil))

	if first.Code != http.StatusOK {
		t.Fatalf("status=%d body=%q", first.Code, first.Body.String())
	}
	if got := first.Header().Get("X-Melodex-Playback-Source"); got != "stream-cache" {
		t.Fatalf("playback source=%q, want stream-cache", got)
	}
	if got := first.Header().Get("Content-Length"); got != strconv.Itoa(len(payload)) {
		t.Fatalf("Content-Length=%q, want %d — 没有长度 ExoPlayer 会把 FLAC 判成不可 seek", got, len(payload))
	}
	if !bytes.Equal(first.Body.Bytes(), payload) {
		t.Fatalf("body length=%d, want %d", first.Body.Len(), len(payload))
	}

	// 第二次请求带 Range:必须由缓存文件直接发 206,且不再打上游。
	hitsAfterFirst := hits
	second := httptest.NewRecorder()
	rangeReq := httptest.NewRequest(http.MethodGet, streamURL, nil)
	rangeReq.Header.Set("Range", "bytes=8-15")
	router.ServeHTTP(second, rangeReq)

	if second.Code != http.StatusPartialContent {
		t.Fatalf("range status=%d, want 206", second.Code)
	}
	if got := second.Header().Get("Content-Range"); got != "bytes 8-15/"+strconv.Itoa(len(payload)) {
		t.Fatalf("Content-Range=%q", got)
	}
	if !bytes.Equal(second.Body.Bytes(), payload[8:16]) {
		t.Fatalf("range body=%v, want %v", second.Body.Bytes(), payload[8:16])
	}
	if hits != hitsAfterFirst {
		t.Fatalf("第二次请求又打了上游: hits %d -> %d", hitsAfterFirst, hits)
	}
}

// TestServerCopyStreamCarriesContentLengthAndRanges 锁住“服务器副本”这条流也必须
// 带 Content-Length 与 Range —— 2026-12-12 真机复验时发现 V2055A 在这条路径上
// 依然是 seekable=false,必须先排除服务端头部缺失。
func TestServerCopyStreamCarriesContentLengthAndRanges(t *testing.T) {
	setupUserTestDB(t)
	alice, err := createUser("alice-server-copy-headers", "alicepass1", RoleUser)
	if err != nil {
		t.Fatalf("create alice: %v", err)
	}
	downloadDir := t.TempDir()
	withLocalMusicDownloadDir(t, downloadDir)

	payload := flacLikePayload(64 * 1024)
	rel := "副本头部测试 - 测试歌手.flac"
	if err := os.WriteFile(filepath.Join(downloadDir, rel), payload, 0o644); err != nil {
		t.Fatalf("write server copy: %v", err)
	}
	if err := recordDownload(alice.ID, rel, "netease", "server-copy-header-1", "副本头部测试", "测试歌手"); err != nil {
		t.Fatalf("record download: %v", err)
	}

	router := musicRouterForUser(alice.ID, RoleUser)
	streamURL := streamURLWithExtra("server-copy-header-1", "netease", "副本头部测试", "测试歌手", "")

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, streamURL, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("X-Melodex-Playback-Source"); got != "server" {
		t.Fatalf("playback source=%q, want server", got)
	}
	if got := rec.Header().Get("Content-Length"); got != strconv.Itoa(len(payload)) {
		t.Fatalf("Content-Length=%q, want %d", got, len(payload))
	}
	if got := rec.Header().Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("Accept-Ranges=%q, want bytes", got)
	}
	if got := rec.Header().Get("Content-Range"); got != "" {
		t.Fatalf("浏览器请求不应补 Content-Range, got %q", got)
	}

	// 原生 ExoPlayer(Dalvik UA):200 全量响应必须补 Content-Range。
	// 某些安卓机型的网络栈会丢掉 Content-Length,ExoPlayer 的
	// HttpUtil.getContentLength(CL, CR) 会用 Content-Range 里的 total 兜底,
	// 否则 FLAC 被判不可 seek(真机 V2055A 的实测表现)。
	dalvikRec := httptest.NewRecorder()
	dalvikReq := httptest.NewRequest(http.MethodGet, streamURL, nil)
	dalvikReq.Header.Set("User-Agent", "Dalvik/2.1.0 (Linux; U; Android 14; V2055A Build/UP1A.231005.007)")
	router.ServeHTTP(dalvikRec, dalvikReq)
	if dalvikRec.Code != http.StatusOK {
		t.Fatalf("dalvik status=%d", dalvikRec.Code)
	}
	wantRange := "bytes 0-" + strconv.Itoa(len(payload)-1) + "/" + strconv.Itoa(len(payload))
	if got := dalvikRec.Header().Get("Content-Range"); got != wantRange {
		t.Fatalf("dalvik Content-Range=%q, want %q", got, wantRange)
	}

	rangeRec := httptest.NewRecorder()
	rangeReq := httptest.NewRequest(http.MethodGet, streamURL, nil)
	rangeReq.Header.Set("User-Agent", "Dalvik/2.1.0 (Linux; U; Android 14; V2055A)")
	rangeReq.Header.Set("Range", "bytes=16-31")
	router.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent {
		t.Fatalf("range status=%d, want 206", rangeRec.Code)
	}
	if got := rangeRec.Header().Get("Content-Range"); got != "bytes 16-31/"+strconv.Itoa(len(payload)) {
		t.Fatalf("Content-Range=%q", got)
	}
	if !bytes.Equal(rangeRec.Body.Bytes(), payload[16:32]) {
		t.Fatalf("range body mismatch")
	}
}

// TestStreamCacheFallsBackToProxyForNonAudio 保证兜底失败时行为不变:
// 上游给的不是音频时不缓存,按原逻辑直连代理发出去。
func TestStreamCacheFallsBackToProxyForNonAudio(t *testing.T) {
	setupUserTestDB(t)
	alice, err := createUser("alice-stream-cache-fallback", "alicepass1", RoleUser)
	if err != nil {
		t.Fatalf("create alice: %v", err)
	}
	withLocalMusicDownloadDir(t, t.TempDir())
	cacheDir := t.TempDir()
	withStreamCacheRoot(t, cacheDir)

	html := []byte("<html>not audio</html>")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(html)
	}))
	t.Cleanup(upstream.Close)
	sidecar := fakeStreamProvider(t, upstream.URL+"/fake")
	t.Setenv("MUSIC_DL_PROVIDER_URL", sidecar.URL)

	router := musicRouterForUser(alice.ID, RoleUser)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet,
		streamURLWithExtra("cache-song-2", "netease", "非音频", "测试歌手", ""), nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%q", rec.Code, rec.Body.String())
	}
	if !bytes.Equal(rec.Body.Bytes(), html) {
		t.Fatalf("fallback body=%q, want upstream html", rec.Body.String())
	}
	if _, _, ok := findStreamCacheFile(&model.Track{Source: "netease", ID: "cache-song-2"}); ok {
		t.Fatalf("非音频响应不应写进流缓存")
	}
}
