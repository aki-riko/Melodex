package web

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	qualityCacheValidTTL   = 7 * 24 * time.Hour
	qualityCacheInvalidTTL = time.Hour
	qualityCacheMaxRows    = 20000
	qqQualityProbeVersion  = "qq-vkey-ag1-refreshkey"
)

type qualityCacheRow struct {
	Key        string    `gorm:"primaryKey;size:64" json:"-"`
	SongID     string    `gorm:"index;not null" json:"id"`
	Source     string    `gorm:"index;not null" json:"source"`
	ExtraHash  string    `gorm:"size:64" json:"extra_hash"`
	Valid      bool      `gorm:"not null" json:"valid"`
	URL        string    `gorm:"type:text" json:"-"`
	SizeBytes  int64     `json:"size_bytes"`
	SizeText   string    `json:"size"`
	Bitrate    string    `json:"bitrate"`
	BitrateNum int       `json:"bitrate_num"`
	CheckedAt  time.Time `gorm:"index;not null" json:"checked_at"`
}

type qualityInspectResult struct {
	Valid      bool
	URL        string
	SizeBytes  int64
	SizeText   string
	Bitrate    string
	BitrateNum int
	Cached     bool
	CheckedAt  time.Time
}

var (
	qualityDownloadURLProvider = resolveQualityDownloadURL
	qualityWarmInFlight        sync.Map
	qualityCacheLastGC         time.Time
	qualityCacheGCMu           sync.Mutex
)

func inspectSongQualityCached(song model.Track, duration int) qualityInspectResult {
	if cached, ok := getCachedQuality(song, duration); ok {
		return cached
	}
	result := inspectSongQuality(song, duration)
	putQualityCache(song, result)
	return result
}

func inspectSongQuality(song model.Track, duration int) qualityInspectResult {
	source := strings.TrimSpace(song.Source)
	id := strings.TrimSpace(song.ID)
	if source == "" || id == "" {
		return qualityInvalidResult()
	}

	urlStr, err := qualityDownloadURLProvider(song)
	if err != nil || strings.TrimSpace(urlStr) == "" {
		return qualityInvalidResult()
	}

	req, reqErr := core.BuildSourceRequest(http.MethodGet, urlStr, source, "bytes=0-1")
	if reqErr != nil {
		return qualityInvalidResult()
	}

	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)

	valid := false
	var size int64

	if err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusPartialContent {
			valid = true
			if cr := resp.Header.Get("Content-Range"); cr != "" {
				if parts := strings.Split(cr, "/"); len(parts) == 2 {
					size, _ = strconv.ParseInt(parts[1], 10, 64)
				}
			}
			if size <= 0 && resp.ContentLength > 0 {
				size = resp.ContentLength
			}
		}
	}

	bitrate, bitrateNum := qualityBitrate(size, duration)
	return qualityInspectResult{
		Valid:      valid,
		URL:        urlStr,
		SizeBytes:  size,
		SizeText:   core.FormatSize(size),
		Bitrate:    bitrate,
		BitrateNum: bitrateNum,
		CheckedAt:  time.Now(),
	}
}

func resolveQualityDownloadURL(song model.Track) (string, error) {
	fn := core.GetDownloadFunc(song.Source)
	if fn == nil {
		return "", fmt.Errorf("unsupported source")
	}
	return fn(&song)
}

func qualityInvalidResult() qualityInspectResult {
	return qualityInspectResult{
		Valid:     false,
		SizeText:  core.FormatSize(0),
		Bitrate:   "-",
		CheckedAt: time.Now(),
	}
}

func qualityBitrate(size int64, duration int) (string, int) {
	if size <= 0 || duration <= 0 {
		return "-", 0
	}
	kbps := int((size * 8) / int64(duration) / 1000)
	if kbps <= 0 {
		return "-", 0
	}
	return fmt.Sprintf("%d kbps", kbps), kbps
}

func qualityResultPayload(result qualityInspectResult) gin.H {
	return gin.H{
		"valid":       result.Valid,
		"url":         result.URL,
		"size":        result.SizeText,
		"size_bytes":  result.SizeBytes,
		"bitrate":     result.Bitrate,
		"bitrate_num": result.BitrateNum,
		"cached":      result.Cached,
		"checked_at":  result.CheckedAt,
	}
}

func getCachedQuality(song model.Track, duration int) (qualityInspectResult, bool) {
	currentDB := db
	if currentDB == nil || isLocalMusicSource(song.Source) {
		return qualityInspectResult{}, false
	}
	key, _ := qualityCacheKey(song)
	if key == "" {
		return qualityInspectResult{}, false
	}
	var row qualityCacheRow
	if err := currentDB.Where("key = ?", key).Limit(1).Find(&row).Error; err != nil || row.Key == "" {
		return qualityInspectResult{}, false
	}
	ttl := qualityCacheValidTTL
	if !row.Valid {
		ttl = qualityCacheInvalidTTL
	}
	if time.Since(row.CheckedAt) > ttl {
		currentDB.Where("key = ?", key).Delete(&qualityCacheRow{})
		return qualityInspectResult{}, false
	}

	if row.Valid && row.SizeBytes > 0 && row.BitrateNum == 0 && duration > 0 {
		row.Bitrate, row.BitrateNum = qualityBitrate(row.SizeBytes, duration)
		// 缓存回写失败只意味着下次还要重算,不影响本次返回 —— 但仍记日志:
		// 若持续失败(表结构/磁盘/权限),"音质信息永远补不上"会是个没有任何
		// 痕迹的现象(2026-11 全库扫描修正:原来用 `_ =` 完全静默)。
		if err := currentDB.Model(&qualityCacheRow{}).Where("key = ?", key).Updates(map[string]interface{}{
			"bitrate":     row.Bitrate,
			"bitrate_num": row.BitrateNum,
		}).Error; err != nil {
			log.Printf("[quality-cache] 回写 bitrate 失败 key=%s: %v", key, err)
		}
	}

	return qualityInspectResult{
		Valid:      row.Valid,
		URL:        row.URL,
		SizeBytes:  row.SizeBytes,
		SizeText:   row.SizeText,
		Bitrate:    row.Bitrate,
		BitrateNum: row.BitrateNum,
		Cached:     true,
		CheckedAt:  row.CheckedAt,
	}, true
}

func putQualityCache(song model.Track, result qualityInspectResult) {
	currentDB := db
	if currentDB == nil || isLocalMusicSource(song.Source) {
		return
	}
	key, extraHash := qualityCacheKey(song)
	if key == "" {
		return
	}
	if result.CheckedAt.IsZero() {
		result.CheckedAt = time.Now()
	}
	if result.SizeText == "" {
		result.SizeText = core.FormatSize(result.SizeBytes)
	}
	if result.Bitrate == "" {
		result.Bitrate = "-"
	}
	row := qualityCacheRow{
		Key:        key,
		SongID:     strings.TrimSpace(song.ID),
		Source:     strings.TrimSpace(song.Source),
		ExtraHash:  extraHash,
		Valid:      result.Valid,
		URL:        result.URL,
		SizeBytes:  result.SizeBytes,
		SizeText:   result.SizeText,
		Bitrate:    result.Bitrate,
		BitrateNum: result.BitrateNum,
		CheckedAt:  result.CheckedAt,
	}
	if err := currentDB.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"song_id", "source", "extra_hash", "valid", "url",
			"size_bytes", "size_text", "bitrate", "bitrate_num", "checked_at",
		}),
	}).Create(&row).Error; err != nil {
		return
	}
	maybeGCQualityCache(currentDB)
}

func markQualityCacheInvalid(song model.Track) {
	result := qualityInvalidResult()
	result.CheckedAt = time.Now()
	putQualityCache(song, result)
}

// warmQualityCache 预热一批歌曲的音质缓存。
//
// 关键点:「哪些已经缓存过」的判断必须在**请求路径外**完成,而且不能逐首点查。
// 改造前这里是 for 循环里对每首歌调一次 getCachedQuality(单行点查)——
// 163 首的歌单就是 163 次 SQL 之后才把 goroutine 起起来,这段时间完全计入用户请求延迟。
// 现在改成一次 IN 批量查询(按 500 分块,远低于 sqlite 999 / postgres 65535 的绑定参数上限),
// 查询数从 O(歌曲数) 降到 O(1)。
//
// 真实探测(打上游取 size/bitrate)仍然只在后台 goroutine 里做,6 并发上限与
// qualityWarmInFlight 的 in-flight 去重语义保持不变。
func warmQualityCache(songs []model.Track, concurrency int) {
	currentDB := db
	if currentDB == nil || len(songs) == 0 {
		return
	}
	if concurrency <= 0 {
		concurrency = 6
	}
	if concurrency > 6 {
		concurrency = 6
	}
	candidates := make([]warmQualityCandidate, 0, len(songs))
	keys := make([]string, 0, len(songs))
	seen := make(map[string]bool)
	for _, song := range songs {
		if isLocalMusicSource(song.Source) {
			continue
		}
		// 没有可用取址词的曲目不预热。
		//
		// 预热会真的去上游取一次地址, 而取址需要一个搜索词: 优先 extra.provider_lookup,
		// 否则歌名+歌手(见 core.resolveProviderSong)。两者都缺时, 取址只能退化成
		// "拿歌曲 ID 当关键词" —— 既必然失败, 又是在白白消耗上游配额。
		// 2026-11 的事故就是这么来的: 97 首缺取址词的曲目被歌单预热挨个打出去,
		// 连续 79 次纯数字搜索后网易回 code=405 全域限流, 连正常歌曲都播不了。
		//
		// 载荷侧(collectionSongsJSON)已经补上 Name/Artist; 这里再挡一道, 保证将来
		// 任何遗漏的调用点都不会重演这次事故。判断依据与取址侧完全一致, 不误伤
		// "有 provider_lookup 但没歌名"的曲目。
		if !hasProviderLookupKeyword(song) {
			continue
		}
		key, _ := qualityCacheKey(song)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		candidates = append(candidates, warmQualityCandidate{song: song, key: key})
		keys = append(keys, key)
	}
	if len(candidates) == 0 {
		return
	}
	// 一次(分块)批量判断已缓存,替代逐首点查。
	cachedKeys := cachedQualityKeys(currentDB, keys)
	list := make([]model.Track, 0, len(candidates))
	for _, candidate := range candidates {
		if _, ok := cachedKeys[candidate.key]; ok {
			continue
		}
		list = append(list, candidate.song)
	}
	if len(list) == 0 {
		return
	}

	// ★ 登记必须在**启动 goroutine 之前**完成（同步执行），不能在 goroutine 内部调用。
	//   否则「goroutine 还没跑起来登记」与「测试已经开始 Wait」会撞上，
	//   sync.WaitGroup 的 Add 与 Wait 并发是未定义行为（可能 panic）。
	warmDone := trackBackgroundWarmer()

	go func() {
		defer warmDone()
		jobs := make(chan model.Track)
		var wg sync.WaitGroup
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for song := range jobs {
					key, _ := qualityCacheKey(song)
					if key == "" {
						continue
					}
					if _, loaded := qualityWarmInFlight.LoadOrStore(key, struct{}{}); loaded {
						continue
					}
					inspectQualityCachedSafely(song)
					qualityWarmInFlight.Delete(key)
				}
			}()
		}
		for _, song := range list {
			jobs <- song
		}
		close(jobs)
		wg.Wait()
	}()
}

type warmQualityCandidate struct {
	song model.Track
	key  string
}

// hasProviderLookupKeyword 判断这首歌有没有可用的取址搜索词。
// 直接复用 core 的规则, 保证与取址侧口径完全一致(两边不一致时预热会白打上游)。
func hasProviderLookupKeyword(song model.Track) bool {
	return core.ProviderLookupKeyword(&song) != ""
}

// warmQualityCacheChunkSize 是 IN 查询的每块 key 数。500 对 sqlite(999 绑定参数上限)
// 与 postgres(65535)都安全。
const warmQualityCacheChunkSize = 500

// cachedQualityKeys 批量返回仍然有效的音质缓存 key(有效期内)。
// 与 getCachedQuality 的 TTL 判定保持一致(valid 7 天 / invalid 1 小时),
// 但只读不写:过期行的清理仍由 getCachedQuality / maybeGCQualityCache 负责。
func cachedQualityKeys(currentDB *gorm.DB, keys []string) map[string]struct{} {
	result := make(map[string]struct{}, len(keys))
	now := time.Now()
	for start := 0; start < len(keys); start += warmQualityCacheChunkSize {
		end := start + warmQualityCacheChunkSize
		if end > len(keys) {
			end = len(keys)
		}
		var rows []qualityCacheRow
		if err := currentDB.Model(&qualityCacheRow{}).
			Select("key", "valid", "checked_at").
			Where("key IN ?", keys[start:end]).
			Find(&rows).Error; err != nil {
			// 查询失败时保守返回:当作"全部未缓存",让后台 goroutine 里的
			// inspectSongQualityCached 自己再判一次缓存(它走 getCachedQuality,
			// 命中就不会打上游)。功能安全,只是那一刻不能省下探测。
			continue
		}
		for _, row := range rows {
			ttl := qualityCacheValidTTL
			if !row.Valid {
				ttl = qualityCacheInvalidTTL
			}
			if now.Sub(row.CheckedAt) > ttl {
				continue
			}
			result[row.Key] = struct{}{}
		}
	}
	return result
}

func qualityCacheKey(song model.Track) (string, string) {
	source := strings.TrimSpace(song.Source)
	id := strings.TrimSpace(song.ID)
	if source == "" || id == "" {
		return "", ""
	}
	extraHash := qualityExtraHash(song.Extra)
	credentialHash := core.CookieFingerprintForSource(source)
	raw := strings.Join([]string{strings.ToLower(source), id, extraHash, credentialHash, qualityProbeVersion(source)}, "\x00")
	sum := sha1.Sum([]byte(raw))
	return hex.EncodeToString(sum[:]), extraHash
}

func qualityProbeVersion(source string) string {
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "qq", "qq_wx":
		return qqQualityProbeVersion
	default:
		return ""
	}
}

// qualityExtraHash 把 extra 里**与取址/音质有关**的字段算进缓存 key。
//
// 为什么必须是白名单, 而不是"整个 extra 全部参与":这个哈希会进 quality_cache 的主键,
// 任何与音质无关的展示型字段一旦写进 extra, 就会把所有历史音质缓存一次性冲掉 ——
// 下次打开歌单时后台要按首歌重新打上游探测, 属于纯浪费的真回归。
// 具体踩点:2026-11 给搜索结果的 extra 加副歌点位(chorus_start_ms / chorus_end_ms)时,
// 按旧实现(全字段参与)会让整库音质缓存失效;这些字段只是给前端画进度条标记用,
// 与"这首歌能不能取到地址、多少码率"毫无关系, 不该参与 key。
//
// 新增字段时的判断标准:它会不会改变取址结果? 会 => 加进白名单; 不会 => 别加。
var qualityExtraKeyAllowlist = map[string]bool{
	"songmid":      true, // QQ 取址依赖的 mid
	"song_id":      true, // 部分源的数值 id
	"hash":         true, // 酷狗等按文件 hash 取址
	"album_id":     true,
	"albumMid":     true,
	"album_mid":    true,
	"is_paid":      true, // 付费标记直接影响能取到哪一档
	"needs_vip":    true,
	"has_lossless": true,
	// play_auth 刻意不算进来: 它是**解密密钥**, 不参与取址, 而且每次取址都会变
	// (汽水实测同一首两次 resolve 返回的 PlayAuth 不同)。算进 key 会让同一首歌
	// 每次取址都换一个 quality_cache 主键, 缓存永不命中, 后台白白重复打上游 ——
	// 正好违反上面"只让影响取址结果的字段参与"的判据。
}

func qualityExtraHash(extra map[string]string) string {
	if len(extra) == 0 {
		return ""
	}
	keys := make([]string, 0, len(extra))
	for key := range extra {
		if !qualityExtraKeyAllowlist[key] {
			continue
		}
		keys = append(keys, key)
	}
	if len(keys) == 0 {
		return ""
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, key := range keys {
		k, _ := json.Marshal(key)
		v, _ := json.Marshal(extra[key])
		parts = append(parts, string(k)+":"+string(v))
	}
	raw := "{" + strings.Join(parts, ",") + "}"
	sum := sha1.Sum([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func maybeGCQualityCache(currentDB *gorm.DB) {
	if currentDB == nil {
		return
	}
	qualityCacheGCMu.Lock()
	defer qualityCacheGCMu.Unlock()
	if time.Since(qualityCacheLastGC) < 5*time.Minute {
		return
	}
	qualityCacheLastGC = time.Now()
	if err := currentDB.Where("checked_at < ? AND valid = ?", time.Now().Add(-qualityCacheInvalidTTL), false).Delete(&qualityCacheRow{}).Error; err != nil {
		return
	}

	var n int64
	if currentDB.Model(&qualityCacheRow{}).Count(&n).Error == nil && n > qualityCacheMaxRows {
		var threshold qualityCacheRow
		if err := currentDB.Order("checked_at DESC").Offset(qualityCacheMaxRows - 1).Limit(1).Find(&threshold).Error; err == nil && threshold.Key != "" {
			currentDB.Where("checked_at < ?", threshold.CheckedAt).Delete(&qualityCacheRow{})
		}
	}
}
