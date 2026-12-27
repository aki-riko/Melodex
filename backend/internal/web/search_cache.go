package web

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm/clause"
)

// 搜索结果缓存:同一查询(type+sources+keyword+exactArtist)的完整结果(含 cover/bitrate
// 等所有元数据)缓存到 settings.db,TTL 内重复搜索直接返回,不重复打上游。
// 结果与用户无关,全局共享(不按用户隔离)。链接解析模式不缓存。
const searchCacheTTL = 24 * time.Hour
const searchCacheMaxAge = 7 * 24 * time.Hour
const searchCacheDefaultRefreshEvery = 30 * time.Minute
const searchCacheBackgroundRefreshRows = 20

// Bump this when the serialized search payload changes. The previous cache
// intentionally removed provider lyrics, so old rows must not hide the new
// embedded-lyric fast path after deployment.
// rank-v6: provider 开始在 extra.lyric 里放逐字歌词(网易 YRC / 酷狗 KRC), payload 变了;
// 不 bump 的话旧行(TTL 24h)会在部署后继续返回行级歌词, 让人以为逐字歌词没生效。
// rank-v8: provider 开始在 extra 里放副歌点位(chorus_start_ms / chorus_end_ms,
// 酷我来自 payInfo.refrain_start、网易来自 /api/song/chorus 批量接口)。同样是 payload
// 形状变了 —— 不 bump 的话旧行会在 24h 内继续返回"没有副歌字段"的旧结果, 前端进度条上
// 就一个标记都不出现, 看起来像新功能没生效(而不是没数据)。
// rank-v9: 同名不同歌只保留主版本的原唱标记(pruneSameTitleOriginals, 2026-12-13)。
// 序列化形状没变, 但缓存里的**徽章内容与顺序**会不同 —— 不 bump 的话旧行(TTL 24h)
// 会继续带着指错歌的原唱徽章, 用户重搜同一个词也看不到修复, 会以为没部署成功。
// rank-v10: 汽水封面 URL 补上字节 CDN 的 ~c5_500x500.webp 后缀(裸路径上游回 400)。
// 形状没变, 但旧行会在 24h 内继续返回取不到图的封面, 看起来像封面修复没生效。
// rank-v11: bilibili 歌名剥掉 -studio_video_<数字> 段与结尾 .mp4(2026-12-17,
// provider 侧 song_to_payload)。形状没变, 但旧行会在 24h 内继续返回带导出残留的
// 旧歌名, 看起来像歌名修复没部署成功 —— 与 v9/v10 同一类, bump 使旧行整体失配。
// rank-v12: QQ 搜索不再丢弃取不到地址的行(is_invalid=true 保留, 2026-12-27) +
// 查询点名歌手时 DJ/改编版豁免翻唱降权(coverPenalty)。两者都改变**成员与顺序**:
// 旧行里 VIP 原版整行缺失、孟子坤的 DJ 版被压在 30 名开外 —— 不 bump 的话
// 旧行(TTL 24h)会让修复在一天内看起来完全没生效。
const searchRankingCacheVersion = "rank-v12"

// native-v4: 网易接上了原生歌词片段检索(netease_source.py, type=1006), 歌词搜索结果
// 的形状/来源都变了; 同理不 bump 的话旧行会在 24h 内继续返回"只有 QQ 命中 + 其余源歌名
// 兜底"的旧结果, 看起来像新实现没生效。
const lyricSearchCacheVersion = "native-v4"

// searchCacheRow 一行缓存。Key 为查询指纹,Payload 为 jsonSearchResponse 的 JSON。
type searchCacheRow struct {
	Key       string    `gorm:"primaryKey;size:64" json:"-"`
	Payload   string    `gorm:"type:text;not null" json:"-"`
	CreatedAt time.Time `gorm:"autoCreateTime" json:"-"`
}

type searchCacheEntry struct {
	Response   jsonSearchResponse
	CreatedAt  time.Time
	Fresh      bool
	Refreshing bool
	// PendingSources 只在"后台补齐任务**此刻确实还在跑**"时非空, 它不来自缓存行。
	//
	// ★ 真实事故(2026-11-27, 用户报「还有 4 个源在后台补齐,结果会自动刷新 / 实际上并没有刷新」):
	//   旧实现把带 PendingSources 的前台响应**原样写进了 24h 缓存**, 于是缓存行里固化了一个
	//   "还有 4 个源在跑"的瞬时状态 —— 而那个后台任务可能早已完成、或随进程重启而消失。
	//   之后每次命中缓存都在复述这个陈旧状态, 前端据此反复等待一个永远不会到来的刷新。
	//   现在 pending 只从内存里的在跑任务派生, 缓存行里不再保存它。
	PendingSources []string
}

// searchCacheKey 计算查询指纹。sources 排序后参与,保证顺序无关。
func searchCacheKey(searchType, keyword, exactArtist string, sources []string) string {
	s := append([]string(nil), sources...)
	sort.Strings(s)
	raw := strings.Join([]string{
		normalizedSearchCacheType(searchType),
		strings.ToLower(strings.TrimSpace(keyword)),
		strings.ToLower(strings.TrimSpace(exactArtist)),
		strings.Join(s, ","),
	}, "\x00")
	sum := sha1.Sum([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func normalizedSearchCacheType(searchType string) string {
	t := strings.ToLower(strings.TrimSpace(searchType))
	if t == "lyric" {
		return t + ":" + lyricSearchCacheVersion + ":" + searchRankingCacheVersion
	}
	return t + ":" + searchRankingCacheVersion
}

// getCachedSearch 命中且未过期返回缓存的响应;否则返回 false。
// 返回的 PendingSources 已由 getSearchCacheEntry 按"内存里的在跑任务"填好。
func getCachedSearch(key string) (jsonSearchResponse, bool) {
	entry, ok := getSearchCacheEntry(key)
	if !ok || !entry.Fresh {
		return jsonSearchResponse{}, false
	}
	return entry.Response, true
}

func getSearchCacheEntry(key string) (searchCacheEntry, bool) {
	var resp jsonSearchResponse
	if db == nil {
		return searchCacheEntry{}, false
	}
	var row searchCacheRow
	if err := db.Where("key = ?", key).Limit(1).Find(&row).Error; err != nil {
		return searchCacheEntry{}, false
	}
	if row.Key == "" {
		return searchCacheEntry{}, false
	}
	if time.Since(row.CreatedAt) > searchCacheMaxAge {
		// 超过最大保留期:顺手删除,返回未命中。
		db.Where("key = ?", key).Delete(&searchCacheRow{})
		return searchCacheEntry{}, false
	}
	if err := json.Unmarshal([]byte(row.Payload), &resp); err != nil {
		return searchCacheEntry{}, false
	}
	_, refreshing := searchCacheRefreshInFlight.Load(key)
	// 从库里读出来的这份 payload 也可能带着旧版本写进去的 PendingSources(见结构体注释里的
	// 2026-11-27 事故), 一律以内存任务状态覆盖:没有在跑的任务就是空。
	resp.PendingSources = nil
	pending := []string(nil)
	if value, ok := searchCompletionInFlight.Load(key); ok {
		if sources, ok := value.([]string); ok && len(sources) > 0 {
			pending = append(pending, sources...)
			resp.PendingSources = pending
		}
	}
	return searchCacheEntry{
		Response:       resp,
		CreatedAt:      row.CreatedAt,
		Fresh:          time.Since(row.CreatedAt) <= searchCacheTTL,
		Refreshing:     refreshing,
		PendingSources: pending,
	}, true
}

// putCachedSearch 写入/更新缓存。空结果不缓存(避免把"暂时搜不到"固化)。
func putCachedSearch(key string, resp jsonSearchResponse) {
	if db == nil || key == "" {
		return
	}
	if len(resp.Songs) == 0 && len(resp.Playlists) == 0 {
		return
	}
	resp.cachedResponseMeta = cachedResponseMeta{}
	// ★ PendingSources 是"此刻还有哪些源没回来"的瞬时状态, **绝不能落库**。
	// 落库的后果(2026-11-27 用户报的正是这个):后台补齐早已完成, 缓存却还在说
	// "还有 4 个源在后台补齐", 前端据此一次次空等一个不会到来的刷新。
	// 慢源是否仍在跑由 getSearchCacheEntry 从内存任务状态派生。
	resp.PendingSources = nil
	data, err := json.Marshal(resp)
	if err != nil {
		return
	}
	if tx := db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"payload", "created_at"}),
	}).Create(&searchCacheRow{Key: key, Payload: string(data), CreatedAt: time.Now()}); tx.Error != nil {
		// 写库失败就不并入索引:索引必须反映库里真实存在的内容,
		// 否则会出现"缓存写失败但索引说查得到"的不一致。
		return
	}
	// 新写入的搜索结果增量并入「搜索结果专辑索引」,避免为了看到新元数据而整体重扫全表。
	mergeSearchAlbumIndexFromResponse(resp)
	maybeGCSearchCache()
}

func deleteCachedSearchKey(key string) (int64, error) {
	if db == nil || strings.TrimSpace(key) == "" {
		return 0, nil
	}
	tx := db.Where("key = ?", key).Delete(&searchCacheRow{})
	if tx.Error != nil {
		return 0, tx.Error
	}
	searchCacheRefreshInFlight.Delete(key)
	// 无法从删除的行反推它贡献了哪些 (source,song_id),所以整体失效专辑索引;
	// 下一次 hydration 会重建(一次流式 SELECT)。
	invalidateSearchAlbumIndex()
	return tx.RowsAffected, nil
}

const searchCacheMaxRows = 5000

var searchCacheLastGC time.Time
var searchCacheGCMu sync.Mutex

// maybeGCSearchCache 节流地清理:先删过期行,再在总行数超上限时按 created_at 删最旧的,
// 防止用大量不同关键词无限撑大 settings.db。最多每 5 分钟跑一次。
func maybeGCSearchCache() {
	searchCacheGCMu.Lock()
	defer searchCacheGCMu.Unlock()
	if time.Since(searchCacheLastGC) < 5*time.Minute {
		return
	}
	searchCacheLastGC = time.Now()
	deleted := int64(0)
	// 删过期
	if tx := db.Where("created_at < ?", time.Now().Add(-searchCacheMaxAge)).Delete(&searchCacheRow{}); tx.Error == nil {
		deleted += tx.RowsAffected
	}
	// 超量则删最旧
	var n int64
	if db.Model(&searchCacheRow{}).Count(&n).Error == nil && n > searchCacheMaxRows {
		var threshold searchCacheRow
		if err := db.Order("created_at DESC").Offset(searchCacheMaxRows - 1).Limit(1).Find(&threshold).Error; err == nil && threshold.Key != "" {
			if tx := db.Where("created_at < ?", threshold.CreatedAt).Delete(&searchCacheRow{}); tx.Error == nil {
				deleted += tx.RowsAffected
			}
		}
	}
	if deleted > 0 {
		// 行被删掉后索引可能还留着已消失的行贡献的元数据。专辑元数据本身是静态信息,
		// 残留旧值不会造成错误展示;但为了与"删缓存键即失效"的语义一致,这里也整体失效。
		invalidateSearchAlbumIndex()
	}
}

func searchCacheRefreshEvery() time.Duration {
	return durationFromEnv("MUSIC_DL_SEARCH_CACHE_REFRESH_INTERVAL", searchCacheDefaultRefreshEvery)
}

func refreshStaleSearchCacheRows(limit int) {
	if db == nil {
		return
	}
	if limit <= 0 {
		limit = searchCacheBackgroundRefreshRows
	}
	var rows []searchCacheRow
	if err := db.Where("created_at < ?", time.Now().Add(-searchCacheTTL)).
		Order("created_at ASC").
		Limit(limit).
		Find(&rows).Error; err != nil {
		return
	}
	for _, row := range rows {
		var resp jsonSearchResponse
		if err := json.Unmarshal([]byte(row.Payload), &resp); err != nil {
			continue
		}
		if strings.TrimSpace(resp.Keyword) == "" || strings.HasPrefix(strings.TrimSpace(resp.Keyword), "http") {
			continue
		}
		refreshSearchCacheAsync(row.Key, resp.Type, resp.Keyword, resp.ExactArtist, resp.Sources, false)
	}
}
