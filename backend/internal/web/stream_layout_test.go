package web

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// 这组测试锁定 2026-12-19 生产事故的修法:
//   起播时服务器副本还没落盘 → stream=1 走在线原始字节;
//   自动下载(embed=1)落盘后副本比在线文件大(带封面/歌词,字节布局不同);
//   之后播放器发 Range 续传,后端不能中途换成副本 —— 否则偏移整体错位。

func rangedAudioUpstream(t *testing.T, payload []byte) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/flac")
		http.ServeContent(w, r, "online.flac", time.Time{}, bytes.NewReader(payload))
	}))
	t.Cleanup(server.Close)
	return server
}

func TestIsStreamRangeContinuation(t *testing.T) {
	cases := []struct {
		header string
		want   bool
	}{
		{"", false},
		{"bytes=0-", false},
		{"bytes=0-15", false},
		{"bytes=1-", true},
		{"bytes=32215517-", true},
		{"bytes=1024-2047", true},
		{"bytes=-100", false},
		{"items=1-2", false},
		{"bytes=abc-", false},
		{"  bytes= 8192 - ", true},
	}
	for _, tc := range cases {
		if got := isStreamRangeContinuation(tc.header); got != tc.want {
			t.Fatalf("isStreamRangeContinuation(%q) = %v, want %v", tc.header, got, tc.want)
		}
	}
}

func TestStreamSessionKeepsOnlineLayoutAfterServerCopyAppears(t *testing.T) {
	setupUserTestDB(t)
	resetStreamLayoutSessionsForTest()
	t.Cleanup(resetStreamLayoutSessionsForTest)

	alice, err := createUser("alice-stream-layout", "alicepass1", RoleUser)
	if err != nil {
		t.Fatalf("create alice: %v", err)
	}
	downloadDir := t.TempDir()
	withLocalMusicDownloadDir(t, downloadDir)
	withStreamCacheRoot(t, t.TempDir())

	const (
		songID = "stream-layout-song-1"
		source = "netease"
		name   = "在线布局测试"
		artist = "歌手甲"
	)
	onlinePayload := flacLikePayload(64 * 1024)
	upstream := rangedAudioUpstream(t, onlinePayload)
	sidecar := fakeStreamProvider(t, upstream.URL+"/online.flac")
	t.Setenv("MUSIC_DL_PROVIDER_URL", sidecar.URL)
	withOnlineStreamURLProvider(t, upstream.URL+"/online.flac", nil)

	router := musicRouterForUser(alice.ID, RoleUser)
	streamURL := streamURLWithExtra(songID, source, name, artist, `{"has_lossless":"1"}`)

	// 1) 副本还不存在:无 Range 起播走在线原始字节。
	first := httptest.NewRecorder()
	router.ServeHTTP(first, httptest.NewRequest(http.MethodGet, streamURL, nil))
	if first.Code != http.StatusOK {
		t.Fatalf("first status=%d body=%q", first.Code, first.Body.String())
	}
	if got := first.Header().Get("X-Melodex-Playback-Source"); got == "server" {
		t.Fatalf("副本还没落盘,不应走服务器副本, source=%q", got)
	}
	if !bytes.Equal(first.Body.Bytes(), onlinePayload) {
		t.Fatalf("first body length=%d, want online %d", first.Body.Len(), len(onlinePayload))
	}

	// 2) 自动下载(embed=1)落盘:副本字节布局与在线原始文件不同(多出元数据前缀)。
	rel := name + " - " + artist + ".flac"
	embeddedPrefix := bytes.Repeat([]byte("M"), 4096)
	copyPayload := append(append([]byte{}, embeddedPrefix...), onlinePayload...)
	if err := os.WriteFile(filepath.Join(downloadDir, rel), copyPayload, 0644); err != nil {
		t.Fatalf("write embedded copy: %v", err)
	}
	if err := recordDownload(alice.ID, rel, source, songID, name, artist); err != nil {
		t.Fatalf("record download: %v", err)
	}

	// 3) 同一客户端 Range 续传:必须继续发在线原始字节布局(不能换成副本)。
	const rangeStart = 8192
	secondReq := httptest.NewRequest(http.MethodGet, streamURL, nil)
	secondReq.Header.Set("Range", "bytes="+strconv.Itoa(rangeStart)+"-")
	second := httptest.NewRecorder()
	router.ServeHTTP(second, secondReq)
	if second.Code != http.StatusPartialContent {
		t.Fatalf("continuation status=%d, want 206, body=%q", second.Code, second.Body.String())
	}
	wantOnlineRange := "bytes " + strconv.Itoa(rangeStart) + "-" + strconv.Itoa(len(onlinePayload)-1) + "/" + strconv.Itoa(len(onlinePayload))
	if got := second.Header().Get("Content-Range"); got != wantOnlineRange {
		t.Fatalf("continuation Content-Range=%q, want online layout %q (中途换副本会让偏移整体错位)", got, wantOnlineRange)
	}
	if !bytes.Equal(second.Body.Bytes(), onlinePayload[rangeStart:]) {
		t.Fatalf("continuation body=%d bytes, want online tail %d bytes", second.Body.Len(), len(onlinePayload)-rangeStart)
	}

	// 4) 另一个客户端(不同 UA)没有在线布局会话:Range 仍按副本优先发,互不串。
	otherReq := httptest.NewRequest(http.MethodGet, streamURL, nil)
	otherReq.Header.Set("User-Agent", "OtherClient/1.0")
	otherReq.Header.Set("Range", "bytes="+strconv.Itoa(rangeStart)+"-")
	other := httptest.NewRecorder()
	router.ServeHTTP(other, otherReq)
	if other.Code != http.StatusPartialContent {
		t.Fatalf("other client status=%d, want 206", other.Code)
	}
	wantCopyRange := "bytes " + strconv.Itoa(rangeStart) + "-" + strconv.Itoa(len(copyPayload)-1) + "/" + strconv.Itoa(len(copyPayload))
	if got := other.Header().Get("Content-Range"); got != wantCopyRange {
		t.Fatalf("other client Content-Range=%q, want copy layout %q", got, wantCopyRange)
	}

	// 5) 同一客户端重新从头起播(无 Range):按副本优先,并切换本会话布局为副本。
	fresh := httptest.NewRecorder()
	router.ServeHTTP(fresh, httptest.NewRequest(http.MethodGet, streamURL, nil))
	if fresh.Code != http.StatusOK {
		t.Fatalf("fresh status=%d", fresh.Code)
	}
	if got := fresh.Header().Get("X-Melodex-Playback-Source"); got != "server" {
		t.Fatalf("重新起播应回到副本优先, source=%q", got)
	}
	if !bytes.Equal(fresh.Body.Bytes(), copyPayload) {
		t.Fatalf("fresh body=%d bytes, want copy %d bytes", fresh.Body.Len(), len(copyPayload))
	}

	// 6) 之后该会话的 Range 续传跟随副本布局。
	lastReq := httptest.NewRequest(http.MethodGet, streamURL, nil)
	lastReq.Header.Set("Range", "bytes=1024-2047")
	last := httptest.NewRecorder()
	router.ServeHTTP(last, lastReq)
	if last.Code != http.StatusPartialContent {
		t.Fatalf("copy continuation status=%d, want 206", last.Code)
	}
	if got, want := last.Header().Get("Content-Range"), "bytes 1024-2047/"+strconv.Itoa(len(copyPayload)); got != want {
		t.Fatalf("copy continuation Content-Range=%q, want %q", got, want)
	}
	if !bytes.Equal(last.Body.Bytes(), copyPayload[1024:2048]) {
		t.Fatalf("copy continuation body mismatch")
	}
}
