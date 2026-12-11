package web

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/fileutil"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
	"github.com/gin-gonic/gin"
)

type mediaDownloadRequest struct {
	track          *model.Track
	stream         bool
	embedMetadata  bool
	saveToServer   bool
	requestedRange string
}

type sourceSwitchResponse struct {
	ID       string            `json:"id"`
	Name     string            `json:"name"`
	Artist   string            `json:"artist"`
	Album    string            `json:"album"`
	AlbumID  string            `json:"album_id"`
	Duration int               `json:"duration"`
	Source   string            `json:"source"`
	Cover    string            `json:"cover"`
	Extra    map[string]string `json:"extra"`
	Score    float64           `json:"score"`
	Link     string            `json:"link"`
}

func filterAvailableSources(requested, supported []string) []string {
	allowed := make(map[string]struct{}, len(supported))
	for _, source := range supported {
		if source = strings.TrimSpace(source); source != "" {
			allowed[source] = struct{}{}
		}
	}
	selected := make([]string, 0, len(requested))
	seen := make(map[string]struct{})
	for _, source := range requested {
		source = strings.TrimSpace(source)
		_, supported := allowed[source]
		_, duplicate := seen[source]
		if source == "" || !supported || duplicate {
			continue
		}
		seen[source] = struct{}{}
		selected = append(selected, source)
	}
	if len(selected) == 0 {
		return append([]string(nil), supported...)
	}
	return selected
}

func RegisterMusicRoutes(api *gin.RouterGroup) {
	registerPlaybackSegmentRoute(api)
	for _, route := range legacyMusicPageRoutes {
		api.GET(route, legacyWebPageGone)
	}
	api.GET("/inspect", inspectTrackRoute)
	api.GET("/switch_source", switchSourceRoute)
	api.GET("/download", downloadTrackRoute)
	api.POST("/download", downloadTrackRoute)
	api.GET("/download_lrc", rateLimitMiddleware(searchRateLimiter), downloadLyricRoute)
	api.POST("/download_lrc", rateLimitMiddleware(searchRateLimiter), downloadLyricRoute)
	api.GET("/download_cover", downloadCoverRoute)
	api.POST("/download_cover", downloadCoverRoute)
	api.GET("/cover_proxy", coverProxyRoute)
	api.GET("/lyric", rateLimitMiddleware(searchRateLimiter), lyricRoute)
	api.POST("/lyric", rateLimitMiddleware(searchRateLimiter), lyricRoute)
}

func inspectTrackRoute(c *gin.Context) {
	// 验活要真去上游探一次(慢源可跑十几秒), 同属"要等上游"的接口。
	extendWriteDeadline(c, searchWriteTimeout)
	track := trackFromQuery(c)
	if isLocalMusicSource(track.Source) {
		localTrack, err := localMusicTrackByID(track.ID)
		if err != nil {
			c.JSON(http.StatusOK, gin.H{"valid": false})
			return
		}
		allowed, err := localMusicReadAllowed(c, localTrack)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "读取下载归属失败"})
			return
		}
		if !allowed {
			c.JSON(http.StatusOK, gin.H{"valid": false})
			return
		}
		payload, _ := inspectLocalMusicFile(track.ID, c.Query("duration"))
		c.JSON(http.StatusOK, payload)
		return
	}
	result := inspectSongQualityCached(*track, track.Duration)
	c.JSON(http.StatusOK, qualityResultPayload(result))
}

func switchSourceRoute(c *gin.Context) {
	duration, _ := strconv.Atoi(strings.TrimSpace(c.Query("duration")))
	selected, score, err := findBestSwitchSong(
		strings.TrimSpace(c.Query("name")),
		strings.TrimSpace(c.Query("artist")),
		strings.TrimSpace(c.Query("source")),
		strings.TrimSpace(c.Query("target")),
		duration,
	)
	if err != nil {
		status := http.StatusNotFound
		if strings.TrimSpace(c.Query("name")) == "" {
			status = http.StatusBadRequest
		}
		c.JSON(status, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, newSourceSwitchResponse(selected, score))
}

func newSourceSwitchResponse(track *model.Track, score float64) sourceSwitchResponse {
	return sourceSwitchResponse{
		ID: track.ID, Name: track.Name, Artist: track.Artist,
		Album: track.Album, AlbumID: track.AlbumID, Duration: track.Duration,
		Source: track.Source, Cover: track.Cover, Extra: track.Extra,
		Score: score, Link: track.Link,
	}
}

func downloadTrackRoute(c *gin.Context) {
	request, err := parseMediaDownloadRequest(c)
	if err != nil {
		c.String(http.StatusBadRequest, err.Error())
		return
	}
	if wantsSaveLocal(c) && !allowSaveLocalRequest(c) {
		return
	}
	if isLocalMusicSource(request.track.Source) {
		serveLocalMusicDownload(c, request.track.ID, request.saveToServer)
		return
	}
	settings := core.GetWebSettings()
	if request.stream {
		if copyRelPath, ok := resolveOwnedServerCopy(c, request.track); ok {
			// 副本优先是既定设计,但当副本是有损、而在线源明确能拿到无损时
			// 必须让位,否则"列表显示无损、实际播放有损"永远无法自愈。
			if shouldStreamFromServerCopy(copyRelPath, request.track) {
				serveOwnedServerCopyPath(c, copyRelPath)
				return
			}
			// 只有在线地址确认可解析时才放弃副本;否则宁可播副本也不要播不了。
			if onlineStreamResolvable(request.track) {
				logStreamCopyBypass(request.track, copyRelPath)
				serveOnlineStream(c, request, settings)
				return
			}
			serveOwnedServerCopyPath(c, copyRelPath)
			return
		}
		// 上游偶尔给不出 Range(见 stream_cache.go 头部):这类流的响应没有
		// Content-Length,ExoPlayer 会把 FLAC 判成不可 seek,seekTo 被静默丢弃。
		// 已经缓存过这首歌的,直接从本地文件发,长度与 206 分段都由 ServeContent 保证。
		if path, extension, ok := findStreamCacheFile(request.track); ok {
			serveStreamCacheFile(c, path, extension)
			return
		}
		serveOnlineStream(c, request, settings)
		return
	}
	switch {
	case request.saveToServer:
		saveTrackToServer(c, request.track, settings, request.embedMetadata)
	case request.embedMetadata:
		serveEmbeddedTrack(c, request.track, settings)
	case request.track.Source == "soda":
		serveSodaTrack(c, request, settings)
	default:
		serveProviderTrack(c, request, settings)
	}
}

// serveOnlineStream 是在线播放的唯一入口(原内联 switch 的播放分支)。
func serveOnlineStream(c *gin.Context, request mediaDownloadRequest, settings core.WebSettings) {
	switch request.track.Source {
	case "soda":
		serveSodaTrack(c, request, settings)
	default:
		serveProviderTrack(c, request, settings)
	}
}

// onlineStreamURLProvider 是可替换的在线源解析入口,便于测试在不打上游的
// 前提下控制"在线源当前是否可解析"。生产默认走 core.GetDownloadFunc。
var onlineStreamURLProvider = func(track *model.Track) (string, error) {
	if track == nil {
		return "", nil
	}
	if track.Source == "soda" {
		media, err := core.ResolveProviderMedia(track)
		return media.URL, err
	}
	resolve := core.GetDownloadFunc(track.Source)
	if resolve == nil {
		return "", nil
	}
	return resolve(track)
}

// onlineStreamResolvable 判断在线源当前是否能解析出非空播放地址。
// 命中 provider 的 10 分钟歌曲缓存时几乎零成本,不会为这次判断额外打上游。
func onlineStreamResolvable(track *model.Track) bool {
	mediaURL, err := onlineStreamURLProvider(track)
	return err == nil && strings.TrimSpace(mediaURL) != ""
}

func parseMediaDownloadRequest(c *gin.Context) (mediaDownloadRequest, error) {
	track := trackFromQuery(c)
	if track.ID == "" || track.Source == "" {
		return mediaDownloadRequest{}, errorsNewMissingMediaParams()
	}
	if track.Name == "" {
		track.Name = "Unknown"
	}
	if track.Artist == "" {
		track.Artist = "Unknown"
	}
	stream := c.Query("stream") == "1"
	rangeHeader := strings.TrimSpace(c.GetHeader("Range"))
	withoutRange := rangeHeader == ""
	// 播放诊断:记录客户端(浏览器 / ExoPlayer)实际发来的 Range。
	//
	// 为什么需要(2026-11 排查「手机端拖动进度条无效,PWA 正常」):
	// 两条播放路径完全不同 —— PWA 走 audio 元素,MSE 已关闭后走普通流;
	// 手机走 ExoPlayer。两边共用这一个入口。若手机端拖动后这里看不到
	// 带大偏移量的 Range 请求,说明 seek 根本没发出来(前端/JS 层问题);
	// 若能看到却仍从头播,说明是 ExoPlayer 对响应的判定问题(头部缺失等)。
	// 没有这条日志只能靠猜,而猜错过两轮了。
	if stream {
		log.Printf("[stream-range] source=%q id=%q range=%q ae=%q ua=%q",
			track.Source, track.ID, rangeHeader, c.GetHeader("Accept-Encoding"), c.GetHeader("User-Agent"))
	}
	return mediaDownloadRequest{
		track:          track,
		stream:         stream,
		embedMetadata:  !stream && withoutRange && c.Query("embed") == "1",
		saveToServer:   !stream && withoutRange && wantsSaveLocal(c),
		requestedRange: rangeHeader,
	}, nil
}

func errorsNewMissingMediaParams() error {
	return fmt.Errorf("Missing params")
}

// resolveOwnedServerCopy 查找当前用户可见的服务器副本相对路径。
// 返回 ok=false 表示没有副本(或查询失败,失败按"无副本"处理并回源)。
func resolveOwnedServerCopy(c *gin.Context, track *model.Track) (string, bool) {
	relativePath, err := existingDownloadRelPathForPlayback(
		currentUserID(c), currentUserIsAdmin(c), localMusicDownloadDir(),
		track.Source, track.ID, track.Name, track.Artist,
	)
	if err != nil {
		log.Printf("[stream] query server copy user=%d: %v", currentUserID(c), err)
		return "", false
	}
	if relativePath == "" {
		return "", false
	}
	return relativePath, true
}

// serveOwnedServerCopyPath 把已解析出的副本按本地文件发流。
func serveOwnedServerCopyPath(c *gin.Context, relativePath string) {
	// 诊断:服务器副本走 ServeContent(Go 内部处理 Range),不会打印区间日志,
	// 而手机端「已下载」的歌走的正是这条路径 —— 不记录就看不到它的 seek 行为。
	if c.Query("stream") == "1" {
		var size int64 = -1
		if info, err := os.Stat(filepath.Join(localMusicDownloadDir(), relativePath)); err == nil {
			size = info.Size()
		}
		log.Printf("[stream-range] server-copy rel=%q size=%d range=%q",
			relativePath, size, c.GetHeader("Range"))
	}
	c.Header("X-Melodex-Playback-Source", "server")
	serveLocalMusicDownload(c, encodeLocalMusicID(relativePath), false)
}

func saveTrackToServer(c *gin.Context, track *model.Track, settings core.WebSettings, embed bool) {
	download, err := core.DownloadSongDataWithTemplate(track, embed, embed, settings.DownloadFilenameTemplate)
	if err != nil {
		respondInternalError(c, "下载失败, 请稍后重试", err)
		return
	}
	unlock := lockServerDownloadIdentity(track.Source, track.ID, track.Name, track.Artist)
	defer unlock()
	conflict, err := hasConflictingDownloadIdentity(settings.DownloadDir, track.Source, track.ID, track.Name, track.Artist)
	if err != nil {
		log.Printf("[download] inspect identity conflict source=%q id=%q: %v", track.Source, track.ID, err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "检查同名版本冲突失败"})
		return
	}
	if conflict {
		download.Filename = core.BuildDownloadFilename(track, download.Ext, filenameTemplateWithSongIdentity(settings.DownloadFilenameTemplate))
	}
	download, err = core.SaveDownloadedSongDataToFile(download, settings.DownloadDir)
	if err != nil {
		// 必须留痕:2026-11 真实事故是下载目录对容器身份不可写(appuser 写 root:root 755),
		// 后端每次都在这里失败却只回 JSON、不打一行日志,表现为「播放不再自动缓存到 NAS」
		// 而完全无迹可循。写入失败是可运维事件,不是静默的业务分支。
		log.Printf("[download] save to server failed source=%q id=%q dir=%q: %v",
			track.Source, track.ID, settings.DownloadDir, err)
		respondInternalError(c, "保存到服务器失败", err)
		return
	}
	relativePath := relPathUnderDir(settings.DownloadDir, download.SavedPath)
	for _, removedPath := range download.RemovedPaths {
		oldRelativePath := relPathUnderDir(settings.DownloadDir, removedPath)
		if oldRelativePath == "" {
			continue
		}
		if err := moveDownloadRecordsToPath(oldRelativePath, relativePath); err != nil {
			log.Printf("[download] migrate ownership old=%q new=%q: %v", oldRelativePath, relativePath, err)
		}
	}
	userID := currentUserID(c)
	recorded := false
	if relativePath != "" && userID > 0 {
		if err := recordDownload(userID, relativePath, track.Source, track.ID, track.Name, track.Artist); err != nil {
			log.Printf("[download] record ownership user=%d rel=%q: %v", userID, relativePath, err)
		} else {
			recorded = true
		}
	}
	invalidateLocalMusicScanCache()
	recordedUserID := uint(0)
	if recorded {
		recordedUserID = userID
	}
	payload := gin.H{
		"status": "ok", "saved": true, "recorded": recorded,
		"recorded_user_id": recordedUserID, "path": download.SavedPath, "filename": download.Filename,
	}
	if download.Warning != "" {
		payload["warning"] = download.Warning
	}
	c.JSON(http.StatusOK, payload)
}

func serveEmbeddedTrack(c *gin.Context, track *model.Track, settings core.WebSettings) {
	download, err := core.DownloadSongDataWithTemplate(track, true, true, settings.DownloadFilenameTemplate)
	if err != nil {
		c.String(http.StatusBadGateway, "Upstream stream error")
		return
	}
	if download.Warning != "" {
		c.Header("X-MusicDL-Warning", download.Warning)
	}
	setDownloadHeader(c, download.Filename)
	c.Data(http.StatusOK, download.ContentType, download.Data)
}

func serveSodaTrack(c *gin.Context, request mediaDownloadRequest, settings core.WebSettings) {
	media, err := core.ResolveProviderMedia(request.track)
	if err != nil || media.PlayAuth == "" {
		markQualityCacheInvalid(*request.track)
		c.String(http.StatusBadGateway, "Soda info error")
		return
	}
	upstreamRequest, err := core.BuildSourceRequest(http.MethodGet, media.URL, "soda", "")
	if err != nil {
		c.String(http.StatusBadGateway, "Soda request error")
		return
	}
	response, err := outboundStreamingHTTPClient.Do(upstreamRequest)
	if err != nil {
		c.String(http.StatusBadGateway, "Soda stream error")
		return
	}
	defer response.Body.Close()
	encrypted, err := readLimitedBody(response.Body, maxBufferedAudioBytes)
	if err != nil {
		c.String(http.StatusBadGateway, "Soda response too large")
		return
	}
	decrypted, err := core.DecryptSodaAudio(encrypted, media.PlayAuth)
	if err != nil {
		c.String(http.StatusInternalServerError, "Decrypt failed")
		return
	}
	extension := core.DetectAudioExt(decrypted)
	filename := core.BuildDownloadFilename(request.track, extension, settings.DownloadFilenameTemplate)
	if !request.stream {
		setDownloadHeader(c, filename)
	}
	clearWriteDeadline(c)
	setFullContentRangeHint(c, int64(len(decrypted)))
	http.ServeContent(c.Writer, c.Request, filename, time.Now(), bytes.NewReader(decrypted))
}

// serveStreamUnavailable 统一处理"这个源现在给不出播放地址"。
//
// 为什么要单独抽出来并把原因带给前端(2026-11-22 真实事故):
// 搜「遗症 格林」时列表里那条来自酷我,而酷我对付费曲(fpay=1)**连取址请求都不发**
// (省一次往返,且防止把 11 秒试听片段当整曲交付)。旧实现只回一句
// "Failed to get URL" + 404,前端拿不到任何原因,只能笼统提示"当前源无法播放,
// 正在自动换源" —— 用户既不知道是"需要会员",也不知道换源是不是正解。
//
// classifyPlaybackOpenError 早就能把「限流(可重试)/付费·下架(不可重试)/其他」分开,
// MSE 分块链路也一直在用它,唯独原生流这条 404 路径此前没接上。这里补齐,
// 响应头约定与分块链路完全一致:X-Melodex-Playback-Retryable + X-Melodex-Playback-Reason。
func serveStreamUnavailable(c *gin.Context, track *model.Track, err error) {
	if track != nil {
		markQualityCacheInvalid(*track)
	}
	if err == nil {
		err = errors.New("provider returned empty download URL")
	}
	reason, retryable := classifyPlaybackOpenError(err)
	if track != nil {
		log.Printf("[stream] 取不到播放地址 source=%q id=%q retryable=%t: %v (%s)",
			track.Source, track.ID, retryable, err, reason)
	}
	c.Header("X-Melodex-Playback-Retryable", boolFlag(retryable))
	// 必须编码成纯 ASCII: 响应头里的中文会被前端 fetch 按"字节→码点"读成 å½ 这类乱码。
	// 详见 encodePlaybackReasonHeader 的注释。
	c.Header("X-Melodex-Playback-Reason", encodePlaybackReasonHeader(reason))
	c.String(http.StatusNotFound, "Failed to get URL")
}

// nativeExoPlayerRequest 判断请求是否来自安卓原生 ExoPlayer(Dalvik UA)。
//
// 为什么需要它(2026-12-12 真机对照):同一份带 Content-Length 的本地副本,
// PKG110(Android 17)报 seekable=true、拖动生效;V2055A(Android 14)报
// seekable=false、所有 seekTo 被 media3 静默丢弃,而两台机器的 APK 版本
// (0.2.4)与原生 seek 代码完全一致。ExoPlayer 用
// HttpUtil.getContentLength(Content-Length, Content-Range) 推导媒体长度:
// 某些机型的网络栈会把 Content-Length 丢掉(透明 gzip / 代理重分块),
// FLAC 因此被判成不可 seek。给这类请求的 200 全量响应补一个 Content-Range,
// 客户端就能从它的 total 里重新拿到 inputLength。
func nativeExoPlayerRequest(c *gin.Context) bool {
	return strings.HasPrefix(strings.TrimSpace(c.GetHeader("User-Agent")), "Dalvik/")
}

// setFullContentRangeHint 只给原生播放器的 200 全量响应补 Content-Range。
// 分段请求(206)由 http.ServeContent / writeProviderRange 自己带,不能覆盖。
func setFullContentRangeHint(c *gin.Context, size int64) {
	if c == nil || size <= 0 || !nativeExoPlayerRequest(c) {
		return
	}
	if strings.TrimSpace(c.GetHeader("Range")) != "" {
		return
	}
	c.Header("Content-Range", fmt.Sprintf("bytes 0-%d/%d", size-1, size))
}

func serveProviderTrack(c *gin.Context, request mediaDownloadRequest, settings core.WebSettings) {
	resolve := core.GetDownloadFunc(request.track.Source)
	if resolve == nil {
		c.String(http.StatusBadRequest, "Unknown source")
		return
	}
	mediaURL, err := resolve(request.track)
	if err != nil || strings.TrimSpace(mediaURL) == "" {
		serveStreamUnavailable(c, request.track, err)
		return
	}
	if fetch, handled, rangeError := core.NewSourceRangeFetch(mediaURL, request.track.Source, request.requestedRange); handled || rangeError != nil {
		if rangeError != nil {
			markQualityCacheInvalid(*request.track)
			c.String(http.StatusBadGateway, "Upstream range error")
			return
		}
		writeProviderRange(c, request, settings, fetch)
		return
	}
	// Range 探测失败:上游这条流既不能分段、也不一定有长度(实测 206 拿不到时
	// 经常是 chunked 200)。播放请求先落一份本地副本,用 ServeContent 发,
	// 保证 Content-Length + 206 都在;否则 ExoPlayer 会把 FLAC 判成不可 seek,
	// media3 的 MediaController.seekTo 会静默丢弃所有拖动(见 stream_cache.go)。
	if request.stream {
		if path, extension, cacheErr := ensureStreamCacheFile(request.track, mediaURL); cacheErr == nil {
			serveStreamCacheFile(c, path, extension)
			return
		} else {
			log.Printf("[stream-cache] 缓存兜底失败,回退直连代理 source=%q id=%q: %v",
				request.track.Source, request.track.ID, cacheErr)
		}
	}
	proxyProviderAudio(c, request, settings, mediaURL)
}

func writeProviderRange(c *gin.Context, request mediaDownloadRequest, settings core.WebSettings, fetch *core.SourceRangeFetch) {
	// 诊断:把"客户端要的区间"与"整首歌的总字节数"记在一起。
	//
	// 2026-11 排查手机端拖动:日志已确认 ExoPlayer 确实发了带偏移的 Range,
	// 但偏移量(570053)远小于"拖到 2 分钟"应有的位置。要判断到底是
	// ① JS 算错了秒数,还是 ② 服务端/上游给的总长度不对导致播放器换算错误,
	// 必须同时看到 requested 的 start 与 total。有了这两个数,
	// 用 start/total*时长 就能反推出播放器以为的目标秒数。
	if request.stream {
		log.Printf("[stream-range] resolved source=%q id=%q start=%d end=%d total=%d ext=%q range=%q",
			request.track.Source, request.track.ID, fetch.Start, fetch.End, fetch.Total, fetch.Ext, request.requestedRange)
	}
	extension := firstAudioExtension(fetch.Ext, request.track.Ext, "mp3")
	filename := core.BuildDownloadFilename(request.track, extension, settings.DownloadFilenameTemplate)
	if request.stream {
		c.Header("Content-Type", core.AudioMimeByExt(extension))
	} else {
		setDownloadHeader(c, filename)
		c.Header("Content-Type", core.AudioMimeByExt(extension))
	}
	c.Header("Accept-Ranges", "bytes")
	c.Header("Content-Length", strconv.FormatInt(fetch.ContentLength, 10))
	if fetch.ContentRange != "" {
		c.Header("Content-Range", fetch.ContentRange)
	} else if fetch.StatusCode == http.StatusOK {
		// 200 全量:给原生播放器补 total(见 setFullContentRangeHint)。
		setFullContentRangeHint(c, fetch.Total)
	}
	c.Status(fetch.StatusCode)
	if _, err := fetch.WriteTo(c.Writer); err != nil {
		log.Printf("[download] range transfer source=%q id=%q: %v", request.track.Source, request.track.ID, err)
	}
}

func proxyProviderAudio(c *gin.Context, request mediaDownloadRequest, settings core.WebSettings, mediaURL string) {
	upstreamRequest, err := core.BuildSourceRequest(http.MethodGet, mediaURL, request.track.Source, request.requestedRange)
	if err != nil {
		c.String(http.StatusBadGateway, "Upstream request error")
		return
	}
	response, err := outboundStreamingHTTPClient.Do(upstreamRequest)
	if err != nil {
		markQualityCacheInvalid(*request.track)
		c.String(http.StatusBadGateway, "Upstream stream error")
		return
	}
	defer response.Body.Close()
	if response.StatusCode >= http.StatusBadRequest {
		markQualityCacheInvalid(*request.track)
		c.String(response.StatusCode, "Upstream stream error")
		return
	}
	copyUpstreamHeaders(c.Writer.Header(), response.Header)
	extension := firstAudioExtension(
		core.DetectAudioExtByContentType(response.Header.Get("Content-Type")),
		audioExtensionFromURL(mediaURL), request.track.Ext, "mp3",
	)
	filename := core.BuildDownloadFilename(request.track, extension, settings.DownloadFilenameTemplate)
	if request.stream {
		contentType := strings.ToLower(strings.TrimSpace(response.Header.Get("Content-Type")))
		if contentType == "" || strings.HasPrefix(contentType, "application/octet-stream") {
			c.Header("Content-Type", core.AudioMimeByExt(extension))
		}
	} else {
		setDownloadHeader(c, filename)
	}
	// Accept-Ranges 只在**确实拿到分段响应**时才由我们主动声明。
	//
	// 2026-11(修「拖动进度条完全不生效」):之前这里什么都不写,靠
	// copyUpstreamHeaders 透传上游的值 —— 上游若声明 bytes 却没真支持分段,
	// 浏览器/ExoPlayer 会以为能随便跳,每次 seek 都变成从头重下,表现为
	// "拖了又回开头"。所以现在以"真拿到 206 + Content-Range"为唯一依据。
	//
	// 但**绝不能**在拿不到时主动写 none:ExoPlayer(手机端)看到
	// Accept-Ranges: none 会直接把媒体源判定为不可 seek,连它本来能做的
	// 缓冲内跳转也会被禁掉 —— 那是比原问题更严重的回归。拿不到分段时
	// 什么都不声明,让上游的声明(若有)继续透传,由播放器自己探测。
	rangeSatisfied := response.StatusCode == http.StatusPartialContent && response.Header.Get("Content-Range") != ""
	if request.requestedRange != "" && rangeSatisfied {
		c.Header("Accept-Ranges", "bytes")
	}
	c.Status(response.StatusCode)
	clearWriteDeadline(c)
	if _, err := io.Copy(c.Writer, response.Body); err != nil {
		log.Printf("[download] proxy transfer source=%q id=%q: %v", request.track.Source, request.track.ID, err)
	}
}

func copyUpstreamHeaders(destination, source http.Header) {
	blocked := map[string]bool{
		"Connection": true, "Transfer-Encoding": true, "Date": true,
		"Access-Control-Allow-Origin": true, "Keep-Alive": true,
		"Proxy-Authenticate": true, "Proxy-Authorization": true,
		"Te": true, "Trailer": true, "Upgrade": true,
	}
	for name, values := range source {
		if blocked[http.CanonicalHeaderKey(name)] {
			continue
		}
		destination[name] = append([]string(nil), values...)
	}
}

func firstAudioExtension(candidates ...string) string {
	for _, extension := range candidates {
		extension = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(extension), "."))
		switch extension {
		case "mp3", "flac", "ogg", "m4a", "wav", "wma", "aac":
			return extension
		}
	}
	return "mp3"
}

func audioExtensionFromURL(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	return strings.TrimPrefix(strings.ToLower(path.Ext(parsed.Path)), ".")
}

func downloadLyricRoute(c *gin.Context) {
	track := trackFromQuery(c)
	saveToServer := wantsSaveLocal(c)
	if saveToServer && !allowSaveLocalRequest(c) {
		return
	}
	if isLocalMusicSource(track.Source) {
		serveLocalMusicLyric(c, track, true, saveToServer)
		return
	}
	lyrics, matched, err := loadLyricWithFallback(track)
	if err != nil || lyrics == "" {
		log.Printf("[lyric] download source=%q id=%q name=%q artist=%q: %v", track.Source, track.ID, track.Name, track.Artist, err)
		c.String(http.StatusNotFound, "Lyric not found")
		return
	}
	setLyricSourceHeaders(c, track, matched)
	lyrics = formatLyricForMode(lyrics, c.DefaultQuery("format", "auto"))
	c.Header("X-Lyric-Format", classifyLyricFormat(lyrics))
	filename := fmt.Sprintf("%s - %s.lrc", track.Name, track.Artist)
	if saveToServer {
		saveWebAssetResponse(c, filename, []byte(lyrics))
		return
	}
	setDownloadHeader(c, filename)
	c.String(http.StatusOK, lyrics)
}

func downloadCoverRoute(c *gin.Context) {
	coverURL := strings.TrimSpace(c.Query("url"))
	if coverURL == "" {
		c.Status(http.StatusBadRequest)
		return
	}
	if err := isPublicHTTPURL(coverURL); err != nil {
		c.Status(http.StatusForbidden)
		return
	}
	saveToServer := wantsSaveLocal(c)
	if saveToServer && !allowSaveLocalRequest(c) {
		return
	}
	data, _, err := core.FetchResourceBytesWithMime(coverURL, strings.TrimSpace(c.Query("source")))
	if err != nil || len(data) == 0 {
		c.Status(http.StatusBadGateway)
		return
	}
	filename := fmt.Sprintf("%s - %s.jpg", c.Query("name"), c.Query("artist"))
	if saveToServer {
		saveWebAssetResponse(c, filename, data)
		return
	}
	setDownloadHeader(c, filename)
	c.Data(http.StatusOK, "image/jpeg", data)
}

func coverProxyRoute(c *gin.Context) {
	coverURL := strings.TrimSpace(c.Query("url"))
	if coverURL == "" {
		c.Status(http.StatusBadRequest)
		return
	}
	if err := isPublicHTTPURL(coverURL); err != nil {
		c.Status(http.StatusForbidden)
		return
	}
	data, contentType, err := loadProxyCover(coverURL, c.Query("source"))
	if err != nil {
		c.Status(http.StatusBadGateway)
		return
	}
	if contentType == "" {
		contentType = "image/jpeg"
	}
	c.Header("Cache-Control", "public, max-age=604800")
	c.Data(http.StatusOK, contentType, data)
}

func loadProxyCover(coverURL, source string) ([]byte, string, error) {
	data, contentType, err := core.GetCachedCover(coverURL, strings.TrimSpace(source))
	if err != nil {
		return nil, "", err
	}
	if len(data) == 0 {
		return nil, "", errors.New("empty cover response")
	}
	return data, contentType, nil
}

func lyricRoute(c *gin.Context) {
	// 在线源歌词要走一次上游搜索, 同属"要等上游"的接口。
	extendWriteDeadline(c, searchWriteTimeout)
	track := trackFromQuery(c)
	if c.Request.Method == http.MethodPost {
		// 历史歌单内嵌的整份歌词可能超过代理 URL 上限，使用只读请求体。
		limitRequestBody(c, 1<<20)
		body, err := io.ReadAll(c.Request.Body)
		if isRequestBodyTooLarge(err) {
			c.AbortWithStatus(http.StatusRequestEntityTooLarge)
			return
		}
		if err != nil {
			c.AbortWithStatus(http.StatusBadRequest)
			return
		}
		lyrics := correctStoredLyrics(c.Request.Context(), track, string(body))
		c.String(http.StatusOK, lyrics)
		return
	}
	if isLocalMusicSource(track.Source) {
		serveLocalMusicLyric(c, track, false)
		return
	}
	if lyrics, ok := loadOwnedServerCopyLyrics(c, track); ok {
		lyrics = correctStoredLyrics(c.Request.Context(), track, lyrics)
		lyrics = formatLyricForMode(lyrics, c.DefaultQuery("format", "auto"))
		c.Header("X-Lyric-Format", classifyLyricFormat(lyrics))
		c.Header("X-Lyric-Source", track.Source)
		c.String(http.StatusOK, lyrics)
		return
	}
	lyrics, matched, err := loadLyricWithFallback(track)
	if err != nil || lyrics == "" {
		log.Printf("[lyric] fetch source=%q id=%q name=%q artist=%q: %v", track.Source, track.ID, track.Name, track.Artist, err)
		writeUnavailableLyric(c)
		return
	}
	if matched != nil {
		lyrics = correctStoredLyrics(c.Request.Context(), matched, lyrics)
	}
	lyrics = formatLyricForMode(lyrics, c.DefaultQuery("format", "auto"))
	c.Header("X-Lyric-Format", classifyLyricFormat(lyrics))
	setLyricSourceHeaders(c, track, matched)
	c.String(http.StatusOK, lyrics)
}

func loadOwnedServerCopyLyrics(c *gin.Context, track *model.Track) (string, bool) {
	if track == nil {
		return "", false
	}
	relativePath, err := existingDownloadRelPathForPlayback(
		currentUserID(c), currentUserIsAdmin(c), localMusicDownloadDir(),
		track.Source, track.ID, track.Name, track.Artist,
	)
	if err != nil {
		log.Printf("[lyric] query server copy user=%d: %v", currentUserID(c), err)
		return "", false
	}
	if relativePath == "" {
		return "", false
	}
	localTrack, err := localMusicTrackByID(encodeLocalMusicID(relativePath))
	if err != nil {
		return "", false
	}
	lyrics, err := readLocalMusicLyrics(localTrack.absPath)
	if err != nil || strings.TrimSpace(lyrics) == "" {
		return "", false
	}
	return lyrics, true
}

func writeUnavailableLyric(c *gin.Context) {
	c.String(http.StatusOK, "[00:00.00] 暂无歌词")
}

func setLyricSourceHeaders(c *gin.Context, requested, matched *model.Track) {
	if matched == nil {
		return
	}
	c.Header("X-Lyric-Source", matched.Source)
	if requested != nil && matched.Source != requested.Source {
		c.Header("X-Lyric-Fallback-Source", matched.Source)
	}
}

func saveWebAssetResponse(c *gin.Context, filename string, data []byte) {
	savedPath, savedFilename, err := saveWebAssetToLocal(filename, data)
	if err != nil {
		// 与 saveTrackToServer 同源:下载目录不可写时封面也存不进去。
		// 不打日志就只能看到「保存封面失败」而查不到是权限还是路径问题。
		log.Printf("[download] save web asset failed file=%q dir=%q: %v",
			filename, core.GetWebSettings().DownloadDir, err)
		writeWebAssetSaveError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok", "saved": true, "path": savedPath, "filename": savedFilename})
}

func writeWebAssetSaveError(c *gin.Context, err error) {
	respondInternalError(c, "保存资源失败", err)
}

func saveWebAssetToLocal(filename string, data []byte) (string, string, error) {
	if len(data) == 0 {
		return "", "", emptyWebAssetError()
	}
	targetDirectory, err := prepareWebAssetDirectory(core.GetWebSettings().DownloadDir)
	if err != nil {
		return "", "", err
	}
	savedFilename := normalizedWebAssetFilename(filename)
	savedPath := filepath.Join(targetDirectory, savedFilename)
	if err := os.WriteFile(savedPath, data, 0o644); err != nil {
		return "", "", err
	}
	return savedPath, savedFilename, nil
}

func emptyWebAssetError() error {
	return fmt.Errorf("empty file data")
}

func prepareWebAssetDirectory(configured string) (string, error) {
	directory := strings.TrimSpace(configured)
	if directory == "" {
		directory = core.DefaultWebDownloadDir
	}
	directory = filepath.Clean(directory)
	return directory, os.MkdirAll(directory, 0o755)
}

func normalizedWebAssetFilename(filename string) string {
	filename = fileutil.SanitizeFilename(strings.TrimSpace(filename))
	if filename != "" {
		return filename
	}
	return "download"
}

func trackFromQuery(c *gin.Context) *model.Track {
	duration, _ := strconv.Atoi(strings.TrimSpace(c.Query("duration")))
	extra := parseSongExtraQuery(c.Query("extra"))
	album := strings.TrimSpace(c.Query("album"))
	if album == "" {
		album = strings.TrimSpace(extra["album"])
	}
	track := new(model.Track)
	track.ID, track.Source = strings.TrimSpace(c.Query("id")), strings.TrimSpace(c.Query("source"))
	track.Name, track.Artist = strings.TrimSpace(c.Query("name")), strings.TrimSpace(c.Query("artist"))
	track.Album, track.Duration = album, duration
	track.Cover, track.Extra = strings.TrimSpace(c.Query("cover")), extra
	return track
}

func parseSongExtraQuery(raw string) map[string]string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.UseNumber()
	var values map[string]any
	if err := decoder.Decode(&values); err != nil {
		return nil
	}
	result := make(map[string]string, len(values))
	for key, value := range values {
		switch typed := value.(type) {
		case string:
			result[key] = typed
		case json.Number:
			result[key] = typed.String()
		case bool:
			result[key] = strconv.FormatBool(typed)
		default:
			if encoded, err := json.Marshal(typed); err == nil {
				result[key] = string(encoded)
			}
		}
	}
	if len(result) == 0 {
		return nil
	}
	return result
}
