package web

// 播放流“可 seek”兜底缓存。
//
// 背景(2026-12-12 真机取证,不是推测):
// 安卓原生播放器走 ExoPlayer。ExoPlayer 只有在**首包响应带 Content-Length**时才会
// 把 FLAC 判成可 seek;否则 FlacExtractor 直接给出 SeekMap.Unseekable。而 media3 的
// MediaController.seekTo(long) 在“当前媒体不可 seek”时是**静默 return**——不报错、
// 不抛异常,JS 侧只看到 promise 正常 resolve。
//
// 真机对照(同一首歌、同一后端、同一天):
//   PKG110: 后端走了 Range 路径 → 响应有 Content-Length → seekable=true → 拖动生效;
//   V2055A: 后端走了 proxy 路径 → 上游是 chunked(没有长度) → seekable=false →
//           10 次拖动全部被丢弃,音频一秒都没动(已用音频指纹交叉验证)。
//
// 上游 CDN 节点是否支持 Range 是逐次解析都会变的,不能假设它总有长度。兜底策略:
// Range 探测失败且本次是**播放**(stream=1)时,先把整首音频落到
// data/cache/streams/<sha1(source|id)>.<ext>,再用 http.ServeContent 发流——
// 后者天然带 Content-Length、Accept-Ranges 与 206 分段,客户端因此可 seek。
//
// 代价:第一次播放会多等一次完整下载(通常 2~4 秒);之后同一首直接命中缓存,
// 起播和拖动都是本地磁盘级。只在“上游不给长度”这条路径上生效,正常 Range 路径不受影响。

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

const (
	streamCacheDirName       = "data/cache/streams"
	streamCacheMaxFileBytes  = int64(512 << 20)
	streamCacheMaxTotalBytes = int64(4 << 30)
	streamCacheFileTTL       = 24 * time.Hour
	streamCacheCleanupPeriod = 10 * time.Minute
	streamCacheDownloadLimit = 2
	streamCacheWaitTimeout   = 90 * time.Second
	streamCacheFetchTimeout  = 3 * time.Minute
)

var (
	// 测试可覆盖(与 coverCacheRoot 同一套做法)。
	streamCacheRoot = func() string { return streamCacheDirName }

	streamCacheKeyLocks      sync.Map // key -> *sync.Mutex
	streamCacheDownloadSlots = make(chan struct{}, streamCacheDownloadLimit)
	streamCacheCleanupMu     sync.Mutex
	streamCacheCleanupLast   time.Time
)

func streamCacheKey(track *model.Track) string {
	if track == nil {
		return ""
	}
	source := strings.TrimSpace(track.Source)
	id := strings.TrimSpace(track.ID)
	if source == "" || id == "" {
		return ""
	}
	sum := sha1.Sum([]byte(source + "\x00" + id))
	return hex.EncodeToString(sum[:])
}

func lockStreamCacheKey(key string) func() {
	value, _ := streamCacheKeyLocks.LoadOrStore(key, &sync.Mutex{})
	mu := value.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// findStreamCacheFile 查找某首歌已经落盘的缓存。返回 (路径, 扩展名, 是否命中)。
// 过期文件在这里顺手删掉;同 key 理论上只会有一份,出现多份时取第一份。
func findStreamCacheFile(track *model.Track) (string, string, bool) {
	key := streamCacheKey(track)
	if key == "" {
		return "", "", false
	}
	matches, err := filepath.Glob(filepath.Join(streamCacheRoot(), key+".*"))
	if err != nil {
		return "", "", false
	}
	for _, path := range matches {
		if strings.HasSuffix(path, ".tmp") {
			continue
		}
		info, err := os.Stat(path)
		if err != nil || info.Size() <= 0 {
			continue
		}
		if time.Since(info.ModTime()) > streamCacheFileTTL {
			_ = os.Remove(path)
			continue
		}
		ext := strings.TrimPrefix(filepath.Ext(path), ".")
		return path, ext, true
	}
	return "", "", false
}

// ensureStreamCacheFile 保证这首歌有一份**带长度的本地副本**,返回文件路径与扩展名。
//
// mediaURL 必须由调用方刚刚解析得到(signed URL 有有效期),这里只负责下载一次。
// 并发请求同一首歌时,后来者等第一个下载完成,不会重复打上游。
func ensureStreamCacheFile(track *model.Track, mediaURL string) (string, string, error) {
	if track == nil || strings.TrimSpace(mediaURL) == "" {
		return "", "", fmt.Errorf("stream cache: missing track or media url")
	}
	if streamCacheKey(track) == "" {
		return "", "", fmt.Errorf("stream cache: missing source or id")
	}
	if path, ext, ok := findStreamCacheFile(track); ok {
		return path, ext, nil
	}

	unlock := lockStreamCacheKey(streamCacheKey(track))
	defer unlock()
	// 等锁期间可能已经被另一个请求下载好了。
	if path, ext, ok := findStreamCacheFile(track); ok {
		return path, ext, nil
	}

	select {
	case streamCacheDownloadSlots <- struct{}{}:
		defer func() { <-streamCacheDownloadSlots }()
	case <-time.After(streamCacheWaitTimeout):
		return "", "", fmt.Errorf("stream cache: no download slot within %s", streamCacheWaitTimeout)
	}

	request, err := core.BuildSourceRequest(http.MethodGet, mediaURL, track.Source, "")
	if err != nil {
		return "", "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), streamCacheFetchTimeout)
	defer cancel()
	request = request.WithContext(ctx)
	response, err := outboundStreamingHTTPClient.Do(request)
	if err != nil {
		return "", "", err
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return "", "", fmt.Errorf("stream cache: upstream status %s", response.Status)
	}

	contentType := response.Header.Get("Content-Type")
	head := make([]byte, 64)
	read, readErr := io.ReadFull(response.Body, head)
	if readErr != nil && readErr != io.ErrUnexpectedEOF && readErr != io.EOF {
		return "", "", readErr
	}
	head = head[:read]
	if !core.LooksLikeAudioData(contentType, head) {
		return "", "", fmt.Errorf("stream cache: upstream is not audio (%s)", contentType)
	}

	extension := core.DetectAudioExt(head)
	if extension == "" {
		extension = core.DetectAudioExtByContentType(contentType)
	}
	if extension == "" {
		extension = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(track.Ext), "."))
	}
	if extension == "" {
		extension = "mp3"
	}

	if err := os.MkdirAll(streamCacheRoot(), 0o755); err != nil {
		return "", "", err
	}
	key := streamCacheKey(track)
	tmp := filepath.Join(streamCacheRoot(), key+".tmp")
	file, err := os.Create(tmp)
	if err != nil {
		return "", "", err
	}
	committed := false
	defer func() {
		if !committed {
			_ = file.Close()
			_ = os.Remove(tmp)
		}
	}()

	written := int64(read)
	if _, err := file.Write(head); err != nil {
		return "", "", err
	}
	remaining := streamCacheMaxFileBytes - written + 1
	rest, copyErr := io.Copy(file, io.LimitReader(response.Body, remaining))
	written += rest
	if copyErr != nil {
		return "", "", copyErr
	}
	if written > streamCacheMaxFileBytes {
		return "", "", fmt.Errorf("stream cache: audio too large (%d bytes)", written)
	}
	if err := file.Close(); err != nil {
		return "", "", err
	}

	finalPath := filepath.Join(streamCacheRoot(), key+"."+extension)
	if err := os.Rename(tmp, finalPath); err != nil {
		return "", "", err
	}
	committed = true
	maybeCleanupStreamCache()
	return finalPath, extension, nil
}

// serveStreamCacheFile 用 http.ServeContent 发缓存文件:Content-Length、Accept-Ranges、
// 206 分段、If-Range 全部由标准库处理,客户端因此能判定为可 seek。
func serveStreamCacheFile(c *gin.Context, path, extension string) {
	file, err := os.Open(path)
	if err != nil {
		log.Printf("[stream-cache] open %q: %v", path, err)
		c.String(http.StatusInternalServerError, "stream cache error")
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		log.Printf("[stream-cache] stat %q: %v", path, err)
		c.String(http.StatusInternalServerError, "stream cache error")
		return
	}
	if extension != "" {
		c.Header("Content-Type", core.AudioMimeByExt(extension))
	}
	// 200 全量:给原生播放器补 Content-Range(见 setFullContentRangeHint)。
	setFullContentRangeHint(c, info.Size())
	c.Header("X-Melodex-Playback-Source", "stream-cache")
	http.ServeContent(c.Writer, c.Request, filepath.Base(path), info.ModTime(), file)
}

// maybeCleanupStreamCache 节流检查缓存目录总大小,超过上限时按 mtime 删最旧的,
// 直到降到上限的 80%。与封面缓存同一套策略,最多每 10 分钟跑一次。
func maybeCleanupStreamCache() {
	streamCacheCleanupMu.Lock()
	defer streamCacheCleanupMu.Unlock()
	if time.Since(streamCacheCleanupLast) < streamCacheCleanupPeriod {
		return
	}
	streamCacheCleanupLast = time.Now()

	entries, err := os.ReadDir(streamCacheRoot())
	if err != nil {
		return
	}
	type cachedFile struct {
		path    string
		size    int64
		modTime time.Time
	}
	files := make([]cachedFile, 0, len(entries))
	var total int64
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		files = append(files, cachedFile{
			path:    filepath.Join(streamCacheRoot(), entry.Name()),
			size:    info.Size(),
			modTime: info.ModTime(),
		})
		total += info.Size()
	}
	if total <= streamCacheMaxTotalBytes {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].modTime.Before(files[j].modTime) })
	target := streamCacheMaxTotalBytes * 8 / 10
	for _, file := range files {
		if total <= target {
			break
		}
		if err := os.Remove(file.path); err == nil {
			total -= file.size
		}
	}
}
