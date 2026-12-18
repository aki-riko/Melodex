package web

import (
	"sort"
	"strings"

	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

// 同名不同歌时, 只让「主版本」保留原唱标记(2026-12-13)。
//
// ★ 为什么需要这一步
//
// 平台给的原唱字段(网易 originCoverType / 酷狗 isoriginal / 酷我 originalsongtype)
// 是**每首歌实体**的属性: "这个录音是不是原唱版(相对翻唱而言)"。
// 它**不是**"这首歌是不是你搜的那个歌名的原唱"。不同作品共用同一歌名时,
// 每首都可以合法地被标为原唱。
//
// 真实案例(2026-12-13, 用户报「原唱识别对同名歌曲识别不太友好」):
//
//	搜「Missing my lover」时, 用户想听的那版《Missing My Lover / 瓦特》
//	歌词与澤野弘之《Call your name》完全相同(实测两首歌的 LRC 都含
//	"I'm crying / Missing my lover"), 网易把它标为 originCoverType=2(翻唱);
//	而列表里唯一带「原唱」徽章的《Missing My Lover / Sammy Robz & The Heart Throbz》
//	是另一首同名英文歌。徽章因此指到了用户没在找的那首歌上。
//
// ★ 规则
//
// 同一歌名(忽略大小写与首尾空白, **不做任何后缀归一** —— "晴天" 与 "晴天 (Live)"
// 是不同歌名)下存在两个及以上**不同歌手组**时, 只保留主版本那一组的原唱标记,
// 其余歌手组的 is_original / is_original_source 删除。
//
// 主版本有两档判据:
//
//  1. 查询词点名了某位歌手(如「童话 光良」)时, 那位歌手的组就是主版本 ——
//     用户已经用查询表达了要听谁的版本;
//  2. 否则取该歌名下综合分(combinedScore, 与用户看到的排序同一套打分)最高的
//     一行所在的歌手组; 同分依次按上游名次、行数、首次出现顺序决出,
//     保证结果确定、不受 map 遍历顺序影响。
//
// 若主版本本身不是原唱, 该歌名下所有原唱标记都不显示 —— 宁可少标, 也不能把
// 同名另一首歌的原唱徽章指给用户正在找的歌(与 search_original.go 的
// "宁可漏标, 不可错标" 同一纪律)。
//
// ★ 边界
//
//   - 同一歌手组的全部行(同一首原唱在多个源的副本)都会保留标记 —— 用户希望每个
//     源的同一首歌都显示「原唱」, 只有"不同作品"才会被收掉。
//   - 只有一个歌手组(或只有空歌手行)时不处理, 保持原行为。
//   - 只删两个展示键, 不改 Name/Artist/Extra 里的其他字段, 也不影响排序输入。
//   - 标记在写进 24h 搜索缓存**之前**收敛, 命中缓存的用户看到的是同一份结果。
//   - Subsonic search3 与 /api/v1/search 共用本函数, 两处行为一致。
func pruneSameTitleOriginals(songs []model.Track, query string) int {
	if len(songs) < 2 {
		return 0
	}
	query = strings.TrimSpace(query)
	if query == "" {
		return 0
	}

	// 歌名 → 歌手组 → 组信息。切片保存歌名的首次出现顺序, 让结果确定。
	titleOrder := make([]string, 0, len(songs))
	titleGroups := make(map[string]map[string]*sameTitleArtistGroup, len(songs))

	for index := range songs {
		titleKey := strings.ToLower(strings.TrimSpace(songs[index].Name))
		if titleKey == "" {
			continue
		}
		groups, exists := titleGroups[titleKey]
		if !exists {
			groups = make(map[string]*sameTitleArtistGroup)
			titleGroups[titleKey] = groups
			titleOrder = append(titleOrder, titleKey)
		}
		artistKey := sameWorkArtistKey(songs[index].Artist)
		group, exists := groups[artistKey]
		if !exists {
			group = &sameTitleArtistGroup{
				artist:     songs[index].Artist,
				bestScore:  combinedScore(songs[index], query),
				bestRank:   upstreamRankScore(songs[index]),
				firstIndex: index,
			}
			groups[artistKey] = group
		}
		group.indices = append(group.indices, index)
		if score := combinedScore(songs[index], query); score > group.bestScore {
			group.bestScore = score
		}
		if rank := upstreamRankScore(songs[index]); rank > group.bestRank {
			group.bestRank = rank
		}
		if isOriginalSong(songs[index]) {
			group.hasOriginal = true
		}
	}

	pruned := 0
	for _, titleKey := range titleOrder {
		groups := titleGroups[titleKey]
		if len(groups) < 2 {
			continue
		}
		var intent *sameTitleArtistGroup
		nonEmptyGroups := 0
		intentGroups := 0
		for artistKey, group := range groups {
			if artistKey == "" {
				// 缺歌手的行不可能是"主版本": 没有歌手信息无法指认作品。
				continue
			}
			nonEmptyGroups++
			if queryMentionsArtist(query, group.artist) {
				intentGroups++
				intent = group
			}
		}
		// 只有一个可辨认的歌手组时不存在"不同作品", 保持原行为。
		if nonEmptyGroups < 2 {
			continue
		}
		canonical := intent
		// 查询没有点名歌手(或同时点名了多位)时, 按综合分挑主版本。
		if intentGroups != 1 {
			canonical = nil
			for artistKey, group := range groups {
				if artistKey == "" {
					continue
				}
				if canonical == nil || betterArtistGroup(group, canonical) {
					canonical = group
				}
			}
		}
		if canonical == nil {
			continue
		}
		hasAnyOriginal := false
		for _, group := range groups {
			if group.hasOriginal {
				hasAnyOriginal = true
				break
			}
		}
		if !hasAnyOriginal {
			continue
		}
		for _, group := range groups {
			if group == canonical {
				continue
			}
			for _, index := range group.indices {
				if !isOriginalSong(songs[index]) {
					continue
				}
				delete(songs[index].Extra, "is_original")
				delete(songs[index].Extra, "is_original_source")
				pruned++
			}
		}
	}
	return pruned
}

// sameTitleArtistGroup 是同一歌名下一个歌手组(同一件作品)的聚合信息。
type sameTitleArtistGroup struct {
	artist      string
	indices     []int
	bestScore   int
	bestRank    int
	firstIndex  int
	hasOriginal bool
}

// betterArtistGroup 判断 a 是否比 b 更应作为同名歌曲的主版本。
// bestScore 用的是与排序相同的综合分, 因此"主版本"就是用户在同一歌名下
// 最先看到的那一组; 同分按上游名次、行数、首次出现顺序依次决出。
func betterArtistGroup(a, b *sameTitleArtistGroup) bool {
	if a.bestScore != b.bestScore {
		return a.bestScore > b.bestScore
	}
	if a.bestRank != b.bestRank {
		return a.bestRank > b.bestRank
	}
	if len(a.indices) != len(b.indices) {
		return len(a.indices) > len(b.indices)
	}
	return a.firstIndex < b.firstIndex
}

// sameWorkArtistKey 把歌手串归一成"是否同一批人"的键, 与 sameArtistExactly
// 使用同一套分词(顺序无关): "陈奕迅/王菲" 与 "王菲/陈奕迅" 同键。
//
// 空歌手返回空串; 调用方据此把缺歌手的行排除在主版本判定之外。
func sameWorkArtistKey(artist string) string {
	tokens := splitArtistTokens(artist)
	keys := make([]string, 0, len(tokens))
	for _, token := range tokens {
		if normalized := normalizeArtistToken(token); normalized != "" {
			keys = append(keys, normalized)
		}
	}
	if len(keys) == 0 {
		return ""
	}
	sort.Strings(keys)
	return strings.Join(keys, "\x00")
}

// queryMentionsArtist 判断查询词是否点名了某位歌手(用于主版本判定)。
//
// 整串包含(「童话 光良」)或任一分词包含(「Missing my lover Sammy Robz」)都算。
// 单字歌手/分词一律跳过(如「O」会命中任何含字母 o 的查询词), 避免把不相关的歌手
// 误判成查询意图。
// 这是"用户已经用查询表达了要听谁的版本", 比综合分更直接; 分词与
// sameWorkArtistKey 一致, 因此合唱顺序不同也能命中。
func queryMentionsArtist(query, artist string) bool {
	artist = normalizeArtistToken(artist)
	if len([]rune(artist)) < 2 {
		return false
	}
	query = strings.ToLower(query)
	if strings.Contains(query, artist) {
		return true
	}
	for _, token := range splitArtistTokens(artist) {
		token = normalizeArtistToken(token)
		if len([]rune(token)) < 2 {
			continue
		}
		if strings.Contains(query, token) {
			return true
		}
	}
	return false
}
