package web

// stream=1 会话的字节布局固定(2026-12-19 生产事故)。
//
// 背景(生产日志实测,不是推测):
//   16:22:06 起播《盲选》时服务器副本还没落盘,stream=1 走在线源发的是
//   上游原始 FLAC(60,495,540 字节,无嵌入元数据);
//   16:22:30 自动下载(embed=1)把带封面/歌词的副本落盘(61,130,734 字节);
//   16:24:01 ExoPlayer 续传 `Range: bytes=32215517-` 时,下载分支按"副本优先"
//   改发了新副本 —— 同一会话的字节偏移在新旧文件里指向不同音频(嵌入的元数据块
//   把音频整体后移 635,194 字节,约 3 秒),续传数据与播放器已读字节对不上。
//
// 修法:同一客户端(用户 + 曲目 + UA + IP)对同一首歌,记住上一次 stream 响应的
// 字节布局(online:在线/缓存文件的上游原始字节;copy:服务器副本);
//   · Range 中段续传必须继续发同一种布局;
//   · 不带 Range(或 bytes=0-)的全新起播才重新按原有规则(副本优先)选择并更新布局。
//
// 只要"上一轮发的是在线原始字节、这一轮是续传",就优先用缓存文件或在线源;
// 在线源不可解析时仍回退副本(会产生约 3 秒错位,总比播不了强)。

import (
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

const (
	streamLayoutOnline     = "online"
	streamLayoutCopy       = "copy"
	streamLayoutTTL        = 6 * time.Hour
	streamLayoutMaxEntries = 4096
)

type streamLayoutSession struct {
	layout    string
	expiresAt time.Time
}

var (
	streamLayoutMu       sync.Mutex
	streamLayoutSessions = map[string]streamLayoutSession{}
)

func streamLayoutKey(c *gin.Context, track *model.Track) string {
	if c == nil || c.Request == nil || track == nil {
		return ""
	}
	return strings.Join([]string{
		strconv.FormatUint(uint64(currentUserID(c)), 10),
		strings.TrimSpace(track.Source),
		strings.TrimSpace(track.ID),
		strings.TrimSpace(c.Request.UserAgent()),
		c.ClientIP(),
	}, "\x00")
}

// isStreamRangeContinuation 判断 Range 是不是从中段续传。
// ExoPlayer 从字节 0 请求时不发 Range;客户端若显式发 bytes=0- 也算重新开始。
func isStreamRangeContinuation(rangeHeader string) bool {
	unit, specification, found := strings.Cut(strings.TrimSpace(rangeHeader), "=")
	if !found || !strings.EqualFold(strings.TrimSpace(unit), "bytes") {
		return false
	}
	left, _, found := strings.Cut(strings.TrimSpace(specification), "-")
	if !found {
		return false
	}
	start, err := strconv.ParseInt(strings.TrimSpace(left), 10, 64)
	return err == nil && start > 0
}

func streamLayoutFor(key string) string {
	if key == "" {
		return ""
	}
	now := time.Now()
	streamLayoutMu.Lock()
	defer streamLayoutMu.Unlock()
	session, ok := streamLayoutSessions[key]
	if !ok {
		return ""
	}
	if now.After(session.expiresAt) {
		delete(streamLayoutSessions, key)
		return ""
	}
	return session.layout
}

func rememberStreamLayout(key, layout string) {
	if key == "" || layout == "" {
		return
	}
	now := time.Now()
	streamLayoutMu.Lock()
	defer streamLayoutMu.Unlock()
	if len(streamLayoutSessions) >= streamLayoutMaxEntries {
		for existingKey, session := range streamLayoutSessions {
			if now.After(session.expiresAt) {
				delete(streamLayoutSessions, existingKey)
			}
		}
		if len(streamLayoutSessions) >= streamLayoutMaxEntries {
			streamLayoutSessions = map[string]streamLayoutSession{}
		}
	}
	streamLayoutSessions[key] = streamLayoutSession{
		layout:    layout,
		expiresAt: now.Add(streamLayoutTTL),
	}
}

func resetStreamLayoutSessionsForTest() {
	streamLayoutMu.Lock()
	defer streamLayoutMu.Unlock()
	streamLayoutSessions = map[string]streamLayoutSession{}
}

func streamResponseServed(c *gin.Context) bool {
	if c == nil || !c.Writer.Written() {
		return false
	}
	status := c.Writer.Status()
	return status == http.StatusOK || status == http.StatusPartialContent
}

// serveStableStream 处理 stream=1 请求的字节布局选择并记住本次发布的布局。
func serveStableStream(c *gin.Context, request mediaDownloadRequest, settings core.WebSettings) {
	key := streamLayoutKey(c, request.track)
	continuation := isStreamRangeContinuation(request.requestedRange)

	// 续传必须沿用上一轮发出去的字节布局:副本可能刚自动下载完,
	// 嵌入了封面/歌词的副本与在线原始文件字节布局不同(见文件头说明)。
	if continuation && streamLayoutFor(key) == streamLayoutOnline {
		if path, extension, ok := findStreamCacheFile(request.track); ok {
			serveStreamCacheFile(c, path, extension)
			rememberStreamLayout(key, streamLayoutOnline)
			return
		}
		if onlineStreamResolvable(request.track) {
			serveOnlineStream(c, request, settings)
			if streamResponseServed(c) {
				rememberStreamLayout(key, streamLayoutOnline)
			}
			return
		}
		// 在线源已不可解析:落到下面回退副本(会有约 3 秒错位,总比放不了强)。
	}

	if copyRelPath, ok := resolveOwnedServerCopy(c, request.track); ok {
		// 副本优先是既定设计,但当副本是有损、而在线源明确能拿到无损时
		// 必须让位,否则"列表显示无损、实际播放有损"永远无法自愈。
		if shouldStreamFromServerCopy(copyRelPath, request.track) {
			serveOwnedServerCopyPath(c, copyRelPath)
			rememberStreamLayout(key, streamLayoutCopy)
			return
		}
		// 只有在线地址确认可解析时才放弃副本;否则宁可播副本也不要播不了。
		if onlineStreamResolvable(request.track) {
			logStreamCopyBypass(request.track, copyRelPath)
			serveOnlineStream(c, request, settings)
			if streamResponseServed(c) {
				rememberStreamLayout(key, streamLayoutOnline)
			}
			return
		}
		serveOwnedServerCopyPath(c, copyRelPath)
		rememberStreamLayout(key, streamLayoutCopy)
		return
	}
	// 上游偶尔给不出 Range(见 stream_cache.go 头部):这类流的响应没有
	// Content-Length,ExoPlayer 会把 FLAC 判成不可 seek,seekTo 被静默丢弃。
	// 已经缓存过这首歌的,直接从本地文件发,长度与 206 分段都由 ServeContent 保证。
	if path, extension, ok := findStreamCacheFile(request.track); ok {
		serveStreamCacheFile(c, path, extension)
		// 缓存文件是上游原始字节,与在线源同一种布局。
		rememberStreamLayout(key, streamLayoutOnline)
		return
	}
	serveOnlineStream(c, request, settings)
	if streamResponseServed(c) {
		rememberStreamLayout(key, streamLayoutOnline)
	}
}
