package core

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Range 分块参数。
//
// initialRangeChunkSize 决定第一个 Range 块多大,也就决定播放器多久能拿到足以起播的数据。
// 2026-11 之前它是 32 * 1024,而 32KB 对高码率无损音频(FLAC/ALAC 1400~1600kbps,约 180~200KB/s)
// 来说不足 0.2 秒音频数据:首块写满即 flush,播放器拿到的可播数据极少就起播,后续消费速度
// 超过剩余块到达速度,于是表现成「下一首播了几秒就停、等后续块补齐才继续」。生产 NAS 日志:
// /music/download?stream=1 响应耗时 1.48s / 2.90s / 3.47s / 10.94s(qq 与 netease 源),
// 播放器 diagnostics 里 seq=5 的歌 buffered_end 仅 7.6s(总长 291.5s)就开始播。
// 现与 regularRangeChunkSize 对齐成 256KB,首屏缓冲回到 1 秒以上,不再一开播就断供。
//
// 注意:这只改变分块粒度,transferRange 仍严格按 index 顺序写出,输出字节与 Range 语义完全不变;
// 整首歌不足 256KB 时自然只有一块(此前是 32KB 首块 + 若干常规块),请求数为 1 也更省。
const (
	rangeProbeEnd         int64 = 15
	rangeProbeAttempts          = 2
	rangeProbeRetryDelay        = 150 * time.Millisecond
	initialRangeChunkSize int64 = 256 * 1024
	regularRangeChunkSize int64 = 256 * 1024
	maximumRangeWorkers         = 16
	rangeChunkAttempts          = 3
)

type SourceRangeFetch struct {
	ContentLength int64
	Total         int64
	Start         int64
	End           int64
	StatusCode    int
	URL           string
	Source        string
	ContentRange  string
	ContentType   string
	Ext           string
}

type rangeChunk struct {
	start int64
	end   int64
	index int
}

type rangeChunkResult struct {
	data  []byte
	err   error
	index int
}

func FetchBytesWithMime(urlString, source string) ([]byte, string, error) {
	fetch, ranged, err := NewSourceRangeFetch(urlString, source, "")
	if err != nil {
		return nil, "", err
	}
	if !ranged {
		return fetchBytesSingle(urlString, source)
	}

	var output bytes.Buffer
	if fetch.ContentLength > 0 && fetch.ContentLength <= int64(int(^uint(0)>>1)) {
		output.Grow(int(fetch.ContentLength))
	}
	if _, err := fetch.WriteTo(&output); err != nil {
		return nil, "", err
	}
	return output.Bytes(), fetch.ContentType, nil
}

func FetchResourceBytesWithMime(urlString, source string) ([]byte, string, error) {
	data, contentType, err := fetchBytesSingle(urlString, source)
	if err == nil && len(data) > 0 {
		return data, contentType, nil
	}
	// 历史汽水封面 URL 是裸的字节 CDN 资源路径, 上游现在回 400; 补上图片处理后缀
	// 才能取到。只影响 source=soda 的封面旧数据, 新搜索结果已在 sidecar 侧修正。
	if retryURL, ok := sodaCoverFallbackURL(urlString, source); ok {
		if retryData, retryType, retryErr := fetchBytesSingle(retryURL, source); retryErr == nil && len(retryData) > 0 {
			return retryData, retryType, nil
		}
	}
	return data, contentType, err
}

// sodaCoverFallbackURL 给旧版汽水封面 URL 补字节系图片 CDN 的缩放后缀。
//
// 实测(2026-12, 真实 CDN): 裸 /img/<uri> 回 400; 追加 ~c5_500x500.webp 回 200 webp
// (6~21KB)。只接受 douyinpic 的 /img/ 路径且尚未带 ~ / 查询串的 URL, 不做任意改写。
func sodaCoverFallbackURL(rawURL, source string) (string, bool) {
	if strings.TrimSpace(source) != "soda" {
		return "", false
	}
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Hostname() == "" {
		return "", false
	}
	host := strings.ToLower(parsed.Hostname())
	if host != "douyinpic.com" && !strings.HasSuffix(host, ".douyinpic.com") {
		return "", false
	}
	if !strings.HasPrefix(parsed.Path, "/img/") {
		return "", false
	}
	if strings.Contains(parsed.Path, "~") || parsed.RawQuery != "" {
		return "", false
	}
	return rawURL + "~c5_500x500.webp", true
}

func fetchBytesSingle(urlString, source string) ([]byte, string, error) {
	request, err := BuildSourceRequest(http.MethodGet, urlString, source, "")
	if err != nil {
		return nil, "", err
	}
	response, err := (&http.Client{
		Timeout:       2 * time.Minute,
		CheckRedirect: checkPublicRedirect,
	}).Do(request)
	if err != nil {
		return nil, "", err
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return nil, "", fmt.Errorf("upstream returned %s", response.Status)
	}
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, "", err
	}
	contentType := normalizedContentType(response.Header.Get("Content-Type"))
	if contentType == "" && len(data) > 0 {
		contentType = normalizedContentType(http.DetectContentType(data))
	}
	return data, contentType, nil
}

func NewSourceRangeFetch(urlString, source, requestedRange string) (*SourceRangeFetch, bool, error) {
	probeRange := fmt.Sprintf("bytes=0-%d", rangeProbeEnd)
	client := &http.Client{Timeout: 30 * time.Second, CheckRedirect: checkPublicRedirect}
	reason := ""
	for attempt := 0; attempt < rangeProbeAttempts; attempt++ {
		fetch, handled, rangeError, probeReason := probeSourceRange(client, urlString, source, probeRange, requestedRange)
		if handled || rangeError != nil {
			return fetch, handled, rangeError
		}
		reason = probeReason
		if attempt+1 < rangeProbeAttempts {
			time.Sleep(rangeProbeRetryDelay)
		}
	}
	// 探测失败本身不是错误:调用方会回退到直连代理(或本地缓存兜底)。但这条日志
	// 是判断「这次播放为什么不可 seek」的唯一线索——上游给不出 206 时,响应往往
	// 没有 Content-Length,ExoPlayer 会把 FLAC 判成不可 seek(见 stream_cache.go)。
	log.Printf("[stream-range] probe failed source=%q range=%q: %s", source, requestedRange, reason)
	return nil, false, nil
}

// probeSourceRange 做一次 Range 探测。返回 (结果, handled, 错误, 失败原因)。
// 失败原因只用于日志;handled=false 表示调用方应回退到直连代理。
func probeSourceRange(client *http.Client, urlString, source, probeRange, requestedRange string) (*SourceRangeFetch, bool, error, string) {
	request, err := BuildSourceRequest(http.MethodGet, urlString, source, probeRange)
	if err != nil {
		return nil, false, err, ""
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, false, nil, err.Error()
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusPartialContent {
		return nil, false, nil, fmt.Sprintf("status %s", response.Status)
	}

	total, validTotal := parseContentRangeTotal(response.Header.Get("Content-Range"))
	if !validTotal || total <= 0 {
		return nil, false, nil, fmt.Sprintf("bad content-range %q", response.Header.Get("Content-Range"))
	}
	if total > int64(int(^uint(0)>>1)) {
		return nil, true, fmt.Errorf("download too large: %d bytes", total), ""
	}
	probe, err := io.ReadAll(io.LimitReader(response.Body, rangeProbeEnd+1))
	if err != nil {
		return nil, true, err, ""
	}
	contentType := normalizedContentType(response.Header.Get("Content-Type"))
	if !LooksLikeAudioData(contentType, probe) {
		return nil, true, fmt.Errorf("upstream range response is not audio: %s", contentType), ""
	}
	extension := DetectAudioExtBySignature(probe)
	if extension == "" {
		extension = DetectAudioExtByContentType(contentType)
	}
	if extension != "" && (contentType == "" || contentType == "application/octet-stream") {
		contentType = AudioMimeByExt(extension)
	}

	start, end, partial, validRange := resolveRangeHeader(requestedRange, total)
	if !validRange {
		return nil, true, fmt.Errorf("invalid range: %s", requestedRange), ""
	}
	fetch := newSourceRangeFetch(urlString, source, contentType, extension, start, end, total)
	if partial {
		fetch.StatusCode = http.StatusPartialContent
		fetch.ContentRange = fmt.Sprintf("bytes %d-%d/%d", start, end, total)
	}
	return fetch, true, nil, ""
}

func newSourceRangeFetch(urlString, source, contentType, extension string, start, end, total int64) *SourceRangeFetch {
	return &SourceRangeFetch{
		ContentLength: end - start + 1,
		Total:         total,
		Start:         start,
		End:           end,
		StatusCode:    http.StatusOK,
		URL:           urlString,
		Source:        source,
		ContentType:   contentType,
		Ext:           extension,
	}
}

func (fetch *SourceRangeFetch) WriteTo(writer io.Writer) (int64, error) {
	if fetch == nil {
		return 0, errors.New("nil range fetch")
	}
	return transferRange(writer, fetch.URL, fetch.Source, fetch.Start, fetch.End)
}

func transferRange(writer io.Writer, urlString, source string, start, end int64) (int64, error) {
	if end < start {
		return 0, nil
	}
	chunks := planRangeChunks(start, end, initialRangeChunkSize, regularRangeChunkSize)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	workerSlots := make(chan struct{}, maximumRangeWorkers)
	results := make(chan rangeChunkResult, len(chunks))

	for _, chunk := range chunks {
		chunk := chunk
		go func() {
			select {
			case workerSlots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			data, err := fetchRangeChunk(ctx, urlString, source, chunk.start, chunk.end)
			<-workerSlots
			select {
			case results <- rangeChunkResult{index: chunk.index, data: data, err: err}:
			case <-ctx.Done():
			}
		}()
	}

	next := 0
	var written int64
	pending := make(map[int]rangeChunkResult)
	for next < len(chunks) {
		result := <-results
		if result.err != nil {
			cancel()
			return written, result.err
		}
		pending[result.index] = result
		for {
			ready, exists := pending[next]
			if !exists {
				break
			}
			count, err := writer.Write(ready.data)
			written += int64(count)
			if err != nil {
				cancel()
				return written, err
			}
			if count != len(ready.data) {
				cancel()
				return written, io.ErrShortWrite
			}
			if flusher, ok := writer.(http.Flusher); ok {
				flusher.Flush()
			}
			delete(pending, next)
			next++
		}
	}
	return written, nil
}

func planRangeChunks(start, end, firstSize, regularSize int64) []rangeChunk {
	if end < start || firstSize <= 0 || regularSize <= 0 {
		return nil
	}
	firstEnd := min(end, start+firstSize-1)
	chunks := []rangeChunk{{index: 0, start: start, end: firstEnd}}
	for chunkStart := firstEnd + 1; chunkStart <= end; chunkStart += regularSize {
		chunks = append(chunks, rangeChunk{
			index: len(chunks),
			start: chunkStart,
			end:   min(end, chunkStart+regularSize-1),
		})
	}
	return chunks
}

func fetchRangeChunk(ctx context.Context, urlString, source string, start, end int64) ([]byte, error) {
	var lastError error
	for attempt := 0; attempt < rangeChunkAttempts; attempt++ {
		request, err := BuildSourceRequest(http.MethodGet, urlString, source, fmt.Sprintf("bytes=%d-%d", start, end))
		if err != nil {
			return nil, err
		}
		request = request.WithContext(ctx)
		response, err := (&http.Client{Timeout: 90 * time.Second, CheckRedirect: checkPublicRedirect}).Do(request)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			lastError = err
			continue
		}
		data, readError := io.ReadAll(response.Body)
		_ = response.Body.Close()
		if response.StatusCode != http.StatusPartialContent && response.StatusCode != http.StatusOK {
			lastError = fmt.Errorf("range %d-%d returned %s", start, end, response.Status)
			continue
		}
		if readError != nil {
			lastError = readError
			continue
		}
		expectedLength := end - start + 1
		if int64(len(data)) != expectedLength {
			lastError = fmt.Errorf("range %d-%d returned %d bytes, want %d", start, end, len(data), expectedLength)
			continue
		}
		return data, nil
	}
	return nil, lastError
}

func parseContentRangeTotal(value string) (int64, bool) {
	_, totalText, found := strings.Cut(strings.TrimSpace(value), "/")
	if !found || totalText == "*" {
		return 0, false
	}
	total, err := strconv.ParseInt(strings.TrimSpace(totalText), 10, 64)
	return total, err == nil && total > 0
}

func resolveRangeHeader(value string, total int64) (start, end int64, partial, valid bool) {
	if total <= 0 {
		return 0, 0, false, false
	}
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, total - 1, false, true
	}
	unit, specification, found := strings.Cut(value, "=")
	if !found || !strings.EqualFold(strings.TrimSpace(unit), "bytes") || strings.Contains(specification, ",") {
		return 0, 0, false, false
	}
	left, right, found := strings.Cut(strings.TrimSpace(specification), "-")
	if !found {
		return 0, 0, false, false
	}
	left, right = strings.TrimSpace(left), strings.TrimSpace(right)
	if left == "" {
		suffix, err := strconv.ParseInt(right, 10, 64)
		if err != nil || suffix <= 0 {
			return 0, 0, false, false
		}
		suffix = min(suffix, total)
		return total - suffix, total - 1, true, true
	}

	start, err := strconv.ParseInt(left, 10, 64)
	if err != nil || start < 0 || start >= total {
		return 0, 0, false, false
	}
	if right == "" {
		return start, total - 1, true, true
	}
	end, err = strconv.ParseInt(right, 10, 64)
	if err != nil || end < start {
		return 0, 0, false, false
	}
	return start, min(end, total-1), true, true
}

func normalizedContentType(value string) string {
	mediaType, _, _ := strings.Cut(strings.TrimSpace(value), ";")
	return strings.ToLower(strings.TrimSpace(mediaType))
}

func checkPublicRedirect(request *http.Request, previous []*http.Request) error {
	if len(previous) >= 10 {
		return errors.New("stopped after 10 redirects")
	}
	host := request.URL.Hostname()
	if host == "" {
		return errors.New("redirect to empty host blocked")
	}
	addresses, err := net.LookupIP(host)
	if err != nil || len(addresses) == 0 {
		if literal := net.ParseIP(host); literal != nil {
			addresses = []net.IP{literal}
		} else {
			return errors.New("redirect host unresolvable")
		}
	}
	for _, address := range addresses {
		if blockedRedirectAddress(address) {
			return errors.New("redirect to blocked address")
		}
	}
	return nil
}

func blockedRedirectAddress(address net.IP) bool {
	if address == nil || address.IsLoopback() || address.IsPrivate() || address.IsLinkLocalUnicast() ||
		address.IsLinkLocalMulticast() || address.IsUnspecified() || address.IsMulticast() {
		return true
	}
	ipv4 := address.To4()
	return ipv4 != nil && ipv4[0] == 169 && ipv4[1] == 254
}
