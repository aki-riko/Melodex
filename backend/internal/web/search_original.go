package web

import (
	"errors"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

// errOriginalLookupUnavailable 表示反查源不可用(sidecar 未配置该源)。
// 这是**正常降级**: 反查是增强项, 不可用时只是没有徽章, 不能影响搜索。
var errOriginalLookupUnavailable = errors.New("original lookup source unavailable")

// 原唱标记(extra["is_original"])的补全。
//
// 背景: 网易(originCoverType)/酷狗(isoriginal)/酷我(originalsongtype)的**搜索响应
// 本身就带**原唱字段, 由 sidecar 直接写进 extra["is_original"]="1", 这一路零成本。
// 但 QQ / 咪咕 / 汽水等源拿不到这个字段 —— 若不补, 用户搜「晴天」时 QQ 那批结果
// 一条徽章都没有, 而 QQ 恰好是主力源。
//
// 本文件负责: 对**没有标记**的结果, 用「歌名+歌手」去网易反查一次, 严格匹配上的才补标记。
//
// ★ 三条不可退让的纪律:
//  1. **只标"原唱", 绝不标"翻唱"**。各家标记里的"非原唱"值(酷狗 isoriginal=0、
//     酷我 originalsongtype=0)混着原唱本人的 Live/伴奏版本 —— 实测
//     「晴天 (Live) / 周杰伦」是 0。把它标成翻唱是错标, 比不标更糟。
//  2. **严格匹配, 不命中就留空**。实测反例: 反查「晴天 周杰伦」时, 网易第一条返回的是
//     别人翻唱的「晴天 (原唱 周杰伦) / RyaVocal」—— 放宽匹配就会把翻唱当原唱。
//     所以歌名必须完全相等、歌手必须完全相等。
//  3. **is_original 绝不能进 qualityExtraKeyAllowlist**。它是纯展示字段, 一旦参与
//     quality_cache 主键哈希, 会让整库历史音质缓存一次性失效(见 quality_cache.go 的说明)。
const (
	// originalLookupSource 是反查用的源。选网易: 它的 originCoverType 有官方文档定义
	// (0=未知/1=原唱/2=翻唱), 比"猜"可靠。
	originalLookupSource = "netease"
	// originalLookupMaxQueries 是一次搜索里最多发起几次反查。
	//
	// 为什么不是"每首未标记的歌查一次": 一次搜索常见 40~60 首结果, 其中未标记的可能是
	// 几十首, 逐首反查等于把搜索拖成几十次上游请求。这里改成**按歌名去重后最多查几次**,
	// 命中一首都算赚到, 没命中的保持留空。
	originalLookupMaxQueries = 3
	// originalLookupConcurrency 限反查并发, 与歌词检索补搜同口径(不提高上游并发)。
	originalLookupConcurrency = 2
	// originalLookupBudget 是反查整段的硬预算。超时就放弃, 绝不让它拖慢搜索。
	//
	// 反查发生在搜索**已经拿到结果之后**, 用户此刻看到的是"结果已出、徽章稍后补上",
	// 所以这里给 3s 而不是更长: 宁可少几个徽章, 也不让整次搜索变慢。
	originalLookupBudget = 3 * time.Second
)

// originalLookupFunc 允许测试替换上游调用(不打真实网络)。
var originalLookupFunc = searchProviderSongsForOriginalLookup

// annotateOriginalLookupFunc 是搜索链路实际调用的那一份, 单独命名是为了让
// 「谁在调用反查」在测试里可以被精确替换, 而不影响 originalLookupFunc 的默认实现。
var annotateOriginalLookupFunc = searchProviderSongsForOriginalLookup

// searchProviderSongsForOriginalLookup 是反查入口, 抽成变量便于测试注入。
//
// 复用 core.GetSearchFunc(而不是自己拼 cookie/客户端): 那个函数已经封装了
// 「源是否受支持 + 取哪个 cookie」, 且与常规搜索走同一条 sidecar 链路, 行为一致。
func searchProviderSongsForOriginalLookup(keyword string) ([]model.Track, error) {
	searchFn := core.GetSearchFunc(originalLookupSource)
	if searchFn == nil {
		return nil, errOriginalLookupUnavailable
	}
	return searchFn(keyword)
}

// annotateOriginals 给没有原唱标记的歌曲补标记(原地修改)。
//
// 只处理**未标记**的歌; 已经有 is_original 的(来自网易/酷狗/酷我自带字段)原样保留 ——
// 本源自带的是平台一手标注, 比反查推断更可信, 不覆盖。
//
// 返回实际补上的首数, 供调用方打日志(排查"为什么没徽章"时能一眼看出是没查到还是没触发)。
func annotateOriginals(songs []model.Track, searchFn func(string) ([]model.Track, error)) int {
	if len(songs) == 0 {
		return 0
	}
	if searchFn == nil {
		searchFn = originalLookupFunc
	}

	// 阶段 1(纯本地): 收集"未标记且能查"的目标, 按歌名去重。
	//
	// 按歌名去重, 不是按 source+id: 反查只需要一个搜索词, 同一个歌名(哪怕来自不同源、
	// 不同歌手)共用一次上游搜索更省; 是否命中由阶段 3 的严格匹配逐个判断。
	type lookupTarget struct {
		name   string
		artist string
		query  string
	}
	targets := make([]lookupTarget, len(songs))
	needLookup := make([]bool, len(songs))
	queryIndex := make(map[string]int, len(songs))
	queries := make([]string, 0, originalLookupMaxQueries)

	for i, song := range songs {
		if strings.TrimSpace(song.Extra["is_original"]) != "" {
			continue // 本源自带的标记, 不覆盖
		}
		name := strings.TrimSpace(song.Name)
		artist := strings.TrimSpace(song.Artist)
		// 歌名或歌手缺失时不反查: 网易那边必然匹配不上, 白打一次上游。
		if name == "" || artist == "" {
			continue
		}
		query := name + " " + artist
		index, exists := queryIndex[query]
		if !exists {
			if len(queries) >= originalLookupMaxQueries {
				// 封顶后不再反查: 宁可少几个徽章, 也不让搜索变慢。
				//
				// ★ break 是**有意的**: 后面未处理的歌保持 needLookup=false, 即"留空"。
				//   留空正是确认过的策略 —— 反查不命中/来不及就留空, 绝不猜。
				break
			}
			index = len(queries)
			queryIndex[query] = index
			queries = append(queries, query)
		}
		targets[i] = lookupTarget{name: name, artist: artist, query: query}
		needLookup[i] = true
	}
	if len(queries) == 0 {
		return 0
	}

	// 阶段 2(网络): 并行反查, 带总预算。超时的话已完成的仍然用, 没完成的当没查到。
	results := make([][]model.Track, len(queries))
	done := make(chan struct{})
	var wg sync.WaitGroup
	sem := make(chan struct{}, originalLookupConcurrency)
	for i := range queries {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			found, err := searchFn(queries[index])
			if err != nil {
				log.Printf("[search] original lookup %q failed: %v", queries[index], err)
				return
			}
			results[index] = found
		}(i)
	}
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(originalLookupBudget):
		log.Printf("[search] original lookup timed out after %s (%d queries); using partial results",
			originalLookupBudget, len(queries))
	}

	// 阶段 3(纯本地): 严格匹配后写标记。
	annotated := 0
	for i, song := range songs {
		if !needLookup[i] {
			continue
		}
		target := targets[i]
		if !originalMatched(sourceOriginalCandidates(results[queryIndex[target.query]], target.name, target.artist)) {
			continue
		}
		if song.Extra == nil {
			song.Extra = map[string]string{}
		}
		song.Extra["is_original"] = "1"
		song.Extra["is_original_source"] = originalLookupSource
		songs[i] = song
		annotated++
	}
	return annotated
}

// sourceOriginalCandidates 从反查结果里挑出"严格同名同歌手且被标为原唱"的候选。
func sourceOriginalCandidates(results []model.Track, name, artist string) []model.Track {
	if len(results) == 0 {
		return nil
	}
	out := make([]model.Track, 0, len(results))
	for _, candidate := range results {
		// 严格匹配: 歌名必须完全相等(忽略大小写与首尾空白比, 但不忽略任何后缀)。
		//
		// 不用 normalizeLookupText 这类宽松归一: 实测「晴天」与「晴天 (Live)」若被归一成
		// 同一个名字, 反查就会把 Live 版的原唱标记串到录音室版上, 这正是要防的错标。
		if !strings.EqualFold(strings.TrimSpace(candidate.Name), strings.TrimSpace(name)) {
			continue
		}
		if !sameArtistExactly(candidate.Artist, artist) {
			continue
		}
		out = append(out, candidate)
	}
	return out
}

// originalMatched 判断候选里是否至少有一个被平台标为"原唱"。
func originalMatched(candidates []model.Track) bool {
	for _, candidate := range candidates {
		if strings.TrimSpace(candidate.Extra["is_original"]) == "1" {
			return true
		}
	}
	return false
}

// sameArtistExactly 判定两个歌手串是否"完全相等"。
//
// 规则: 按常见分隔符切成 token 后, token 集合必须**完全相同**(数量与内容都一致)。
// 为什么不是"包含即可": 反查「孤勇者 冯提莫」时网易会返回「孤勇者 / 陈奕迅」,
// 若用包含判断, "冯提莫"匹配不上 —— 但反过来查「孤勇者 陈奕迅」时, 结果里那些
// 合唱版(「陈奕迅/王菲」)就会用包含判断蒙混过关, 这是错的。
//
// ★ 与 json_api.go 里 artistMatches(用于歌词检索的宽松匹配)是**不同**的判据,
// 不要合并: 那个场景容忍度需要宽, 这里需要严。
func sameArtistExactly(left, right string) bool {
	leftTokens := splitArtistTokens(left)
	rightTokens := splitArtistTokens(right)
	if len(leftTokens) == 0 || len(leftTokens) != len(rightTokens) {
		return false
	}
	counts := make(map[string]int, len(leftTokens))
	for _, token := range leftTokens {
		counts[normalizeArtistToken(token)]++
	}
	for _, token := range rightTokens {
		key := normalizeArtistToken(token)
		if counts[key] == 0 {
			return false
		}
		counts[key]--
	}
	return true
}
