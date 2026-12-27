package web

// Subsonic facade —— id 编解码 + search3(联网搜索 + 验活)。
//
// id 编解码:Subsonic 的 id 是不透明字符串,客户端拿它来 stream/getCoverArt。
// 在线源的歌曲需要 source+id+extra 才能解析播放,但 extra 可能较大且含特殊字符,
// 不适合全塞进 id。策略:
//   - id 用 base64url 编码核心字段(source|id|name|artist|album),无状态可解
//   - extra(源特有元数据)存进进程内映射表,id 里带一个短 key 指向它
//
// 映射表用 LRU 上限防内存膨胀;命中失败时降级用 id 里的核心字段(多数源够用)。

import (
	"encoding/base64"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
	"github.com/gin-gonic/gin"
)

// onlineSongIDPrefix 标识这是「在线源歌曲」id(区别于本地曲库 id)。
const onlineSongIDPrefix = "ts1:"

// localSongIDPrefix 标识本地曲库歌曲 id。
const localSongIDPrefix = "loc:"

// songExtraStore 存在线歌曲的 extra 元数据,key 由 source+id 派生。
// 有上限,超出后清空重建(简单防膨胀;extra 丢失时降级用核心字段)。
type songExtraStore struct {
	mu      sync.Mutex
	data    map[string]map[string]string
	maxSize int
}

var globalExtraStore = &songExtraStore{
	data:    make(map[string]map[string]string),
	maxSize: 5000,
}

// coverURLStore 存「艺人名/专辑名 → 在线封面 URL」映射,供 getCoverArt 解析
// artist:/album: 合成 id 的封面(音流忽略响应里的 coverArt 字段,直接拿
// artist/album 的 id 当封面 id 请求,故合成 id 必须能反查到封面 URL)。
type coverURLStore struct {
	mu      sync.Mutex
	data    map[string]string
	maxSize int
}

var globalCoverStore = &coverURLStore{
	data:    make(map[string]string),
	maxSize: 5000,
}

func (s *coverURLStore) put(key, coverURL string) {
	if key == "" || coverURL == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.data) >= s.maxSize {
		s.data = make(map[string]string)
	}
	// 只记首次(搜索结果已按相关性排序,首个通常最具代表性)。
	if _, ok := s.data[key]; !ok {
		s.data[key] = coverURL
	}
}

func (s *coverURLStore) get(key string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data[key]
}

// coverStoreKey 由类型(artist/album)+名称派生 coverURLStore 的键。
func coverStoreKey(kind, name string) string {
	return kind + "\x00" + name
}

// resolveSyntheticCoverURL 解析 artist:/album: 合成 id(可能带音流加的
// ar-/al- 前缀)对应的在线封面 URL;解不出返回空串。
func resolveSyntheticCoverURL(id string) string {
	s := strings.TrimSpace(id)
	// 音流给 getCoverArt 的 id 会加 ar-/al- 前缀,先剥离。
	s = strings.TrimPrefix(s, "ar-")
	s = strings.TrimPrefix(s, "al-")
	var kind string
	switch {
	case strings.HasPrefix(s, "artist:"):
		kind = "artist"
		s = strings.TrimPrefix(s, "artist:")
	case strings.HasPrefix(s, "album:"):
		kind = "album"
		s = strings.TrimPrefix(s, "album:")
	default:
		return ""
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return ""
	}
	return globalCoverStore.get(coverStoreKey(kind, string(raw)))
}

func (s *songExtraStore) put(key string, extra map[string]string) {
	if len(extra) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.data) >= s.maxSize {
		// 超上限直接清空重建(避免无界增长;最坏情况下次播放重搜即可恢复)。
		s.data = make(map[string]map[string]string)
	}
	cloned := make(map[string]string, len(extra))
	for k, v := range extra {
		cloned[k] = v
	}
	s.data[key] = cloned
}

// get 返回 store 内部的**副本**,不是引用。
//
// put 一直有 clone,get 原来没有 —— 这是漏的一半(2026-11 全库扫描发现,
// 由 subsonic_extra_store_test.go 复现:调用方拿到 map 后往里面写,
// 会篡改其他并发请求读到的同一首歌的 extra,`-race` 下也是数据竞争)。
// 当前调用方(decodeOnlineSongID)只是把结果赋给 song.Extra,而 Track.Extra
// 会沿搜索/换源链路被 copyLyricMatchExtra 之类写 —— 一旦写进来就污染全局表。
// 深拷贝成本极低(extra 通常只有几个键),换掉这个隐患很值。
func (s *songExtraStore) get(key string) map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.data[key]
	if !ok || len(v) == 0 {
		return nil
	}
	cloned := make(map[string]string, len(v))
	for k, val := range v {
		cloned[k] = val
	}
	return cloned
}

// extraKey 由 source+id 派生,作为 extra 映射表的键。
func extraKey(source, id string) string {
	return source + "\x00" + id
}

// encodeOnlineSongID 把在线源歌曲编码成 Subsonic id。
// 每个字段独立 base64url 编码后用 "." 连接(. 不在 base64url 字母表中,
// 故字段内含任意字节都不会破坏分隔)。extra 另存映射表。
func encodeOnlineSongID(song model.Track) string {
	globalExtraStore.put(extraKey(song.Source, song.ID), song.Extra)
	fields := []string{song.Source, song.ID, song.Name, song.Artist, song.Album, song.Cover}
	encoded := make([]string, len(fields))
	for i, f := range fields {
		encoded[i] = base64.RawURLEncoding.EncodeToString([]byte(f))
	}
	return onlineSongIDPrefix + strings.Join(encoded, ".")
}

// decodeOnlineSongID 还原在线源歌曲(含从映射表取回 extra)。
// 返回 ok=false 表示这不是合法的在线源 id。
func decodeOnlineSongID(id string) (model.Track, bool) {
	if !strings.HasPrefix(id, onlineSongIDPrefix) {
		return model.Track{}, false
	}
	tokens := strings.Split(strings.TrimPrefix(id, onlineSongIDPrefix), ".")
	if len(tokens) < 6 {
		return model.Track{}, false
	}
	fields := make([]string, 6)
	for i := 0; i < 6; i++ {
		raw, err := base64.RawURLEncoding.DecodeString(tokens[i])
		if err != nil {
			return model.Track{}, false
		}
		fields[i] = string(raw)
	}
	song := model.Track{
		Source: fields[0],
		ID:     fields[1],
		Name:   fields[2],
		Artist: fields[3],
		Album:  fields[4],
		Cover:  fields[5],
	}
	song.Extra = globalExtraStore.get(extraKey(song.Source, song.ID))
	return song, true
}

// encodeLocalSongID 把本地曲库的 track.ID(本身已是 base64url 的相对路径)
// 再包一层 loc: 前缀编码成 Subsonic id,与在线源 id 区分。
func encodeLocalSongID(trackID string) string {
	return localSongIDPrefix + base64.RawURLEncoding.EncodeToString([]byte(trackID))
}

// decodeLocalSongID 还原本地曲库 track.ID(可直接传给 localMusicTrackByID)。
func decodeLocalSongID(id string) (string, bool) {
	if !strings.HasPrefix(id, localSongIDPrefix) {
		return "", false
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(id, localSongIDPrefix))
	if err != nil {
		return "", false
	}
	return string(raw), true
}

// liveCheckSong 对单首在线歌曲做验活 + 探测真实格式。
// 用 NewSourceRangeFetch(与 stream 同一下载路径),它按文件魔数判真实格式 +
// 返回真实总大小 —— 关键:GetDownloadFunc 直连可能拿到 128k mp3,而 stream
// 走 RangeFetch 拿到 VIP FLAC,两者不一致会导致声明 mp3 实流 FLAC 播不出。
func liveCheckSong(song model.Track) (ok bool, size int64, ext string) {
	fn := core.GetDownloadFunc(song.Source)
	if fn == nil {
		return false, 0, ""
	}
	urlStr, err := fn(&song)
	if err != nil || urlStr == "" {
		return false, 0, ""
	}
	// 优先用 RangeFetch(与 stream 同路径):按魔数判真实格式 + 真实大小。
	if rf, handled, rfErr := core.NewSourceRangeFetch(urlStr, song.Source, "bytes=0-1"); rfErr == nil && handled && rf != nil {
		realExt := strings.ToLower(strings.TrimPrefix(rf.Ext, "."))
		total := rf.Total
		if total <= 0 {
			total = rf.ContentLength
		}
		return true, total, realExt
	}
	// 退化:普通 Range 探测(拿不到真实格式时靠 URL/Content-Type 猜)。
	req, reqErr := core.BuildSourceRequest("GET", urlStr, song.Source, "bytes=0-1")
	if reqErr != nil {
		return false, 0, ""
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return false, 0, ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 && resp.StatusCode != 206 {
		return false, 0, ""
	}
	if cr := resp.Header.Get("Content-Range"); cr != "" {
		if parts := strings.Split(cr, "/"); len(parts) == 2 {
			size, _ = strconv.ParseInt(parts[1], 10, 64)
		}
	}
	if size == 0 {
		size = resp.ContentLength
	}
	// 判真实格式:优先 URL 路径后缀,其次 Content-Type。
	ext = detectRealExt(urlStr, resp.Header.Get("Content-Type"))
	return true, size, ext
}

// detectRealExt 从下载 URL 后缀或 Content-Type 判断真实音频格式后缀。
func detectRealExt(urlStr, contentType string) string {
	lower := strings.ToLower(urlStr)
	// 去掉 query 再看后缀
	if i := strings.IndexByte(lower, '?'); i >= 0 {
		lower = lower[:i]
	}
	for _, e := range []string{".flac", ".mp3", ".m4a", ".ogg", ".wav", ".aac"} {
		if strings.HasSuffix(lower, e) {
			return strings.TrimPrefix(e, ".")
		}
	}
	switch {
	case strings.Contains(contentType, "flac"):
		return "flac"
	case strings.Contains(contentType, "mp4"), strings.Contains(contentType, "m4a"):
		return "m4a"
	case strings.Contains(contentType, "ogg"):
		return "ogg"
	case strings.Contains(contentType, "mpeg"):
		return "mp3"
	}
	return ""
}

// liveCheckSongs 并发验活一批歌曲,过滤死链/版权受限,只返回能播的。
// 限并发(默认 6,与前端 useLiveCheck 一致)避免压垮上游。
// 给每首存活歌曲回填真实 Size/Bitrate(用于 Subsonic song 元素展示)。
func liveCheckSongs(songs []model.Track, concurrency int) []model.Track {
	if concurrency <= 0 {
		concurrency = 6
	}
	type result struct {
		idx  int
		song model.Track
		ok   bool
	}
	sem := make(chan struct{}, concurrency)
	resCh := make(chan result, len(songs))
	var wg sync.WaitGroup
	for i, s := range songs {
		wg.Add(1)
		go func(idx int, song model.Track) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			ok, size, ext := liveCheckSong(song)
			if ok {
				applyLiveMediaFacts(&song, size, ext)
			}
			resCh <- result{idx: idx, song: song, ok: ok}
		}(i, s)
	}
	wg.Wait()
	close(resCh)

	// 按原始顺序收集存活结果(保持搜索相关性排序)。
	alive := make([]model.Track, len(songs))
	keep := make([]bool, len(songs))
	for r := range resCh {
		alive[r.idx] = r.song
		keep[r.idx] = r.ok
	}
	out := make([]model.Track, 0, len(songs))
	for i := range alive {
		if keep[i] {
			out = append(out, alive[i])
		}
	}
	return out
}

// songToSubsonicChild 把一首在线歌曲映射成 Subsonic song 元素。
// 带上 albumId/artistId(合成 id)并把封面记入映射表 —— 音流播放页可能
// 用 albumId/artistId 取封面而非 song 自身的 coverArt,缺这俩会拿空 id 查不到图。
// estimateDuration 在源未提供时长时估算秒数:有 size+bitrate 用公式,
// 否则按格式典型码率(FLAC~1000k,mp3~320k)反推。返回 0 表示估不出。
func estimateDuration(size int64, bitrate int, suffix string) int {
	if size <= 0 {
		return 0
	}
	kbps := bitrate
	if kbps <= 0 {
		switch suffix {
		case "flac", "wav":
			kbps = 1000
		case "m4a", "ogg":
			kbps = 256
		default: // mp3 等
			kbps = 320
		}
	}
	sec := (size * 8) / int64(kbps) / 1000
	if sec <= 0 {
		return 0
	}
	return int(sec)
}

func songToSubsonicChild(song model.Track) subsonicChild {
	id := encodeOnlineSongID(song)
	suffix := strings.ToLower(strings.TrimPrefix(song.Ext, "."))
	if suffix == "" {
		suffix = "mp3"
	}
	// duration 缺失时估算:音流等客户端没时长无法建立播放时间轴,会反复重拉
	// 死循环(完整拉几十遍、从不 seek)。有 size+bitrate 时按公式算,否则按
	// 格式典型码率估。宁可估个近似值也不能留空。
	duration := song.Duration
	if duration <= 0 {
		duration = estimateDuration(song.Size, song.Bitrate, suffix)
	}
	bitrate := song.Bitrate
	if bitrate <= 0 && song.Size > 0 && duration > 0 {
		bitrate = int((song.Size * 8) / int64(duration) / 1000)
	}
	child := subsonicChild{
		ID:          id,
		IsDir:       false,
		Title:       displaySongName(song.Source, song.Name),
		Album:       song.Album,
		Artist:      song.Artist,
		Duration:    duration,
		BitRate:     bitrate,
		Size:        song.Size,
		Suffix:      suffix,
		ContentType: core.AudioMimeByExt(suffix),
		Type:        "music",
	}
	if song.Cover != "" {
		child.CoverArt = id // getCoverArt 用同一 id 解析封面
	}
	// 带上 albumId/artistId,并把封面记入映射表(播放页用这俩 id 取封面时能查到)。
	if song.Album != "" {
		child.AlbumID = "album:" + base64.RawURLEncoding.EncodeToString([]byte(song.Album))
		globalCoverStore.put(coverStoreKey("album", song.Album), song.Cover)
	}
	if song.Artist != "" {
		child.ArtistID = "artist:" + base64.RawURLEncoding.EncodeToString([]byte(song.Artist))
		globalCoverStore.put(coverStoreKey("artist", song.Artist), song.Cover)
	}
	return child
}

// subsonicSearch3 处理 search3:联网搜索 → 验活 → 映射成 searchResult3。
// query 为空时返回空结果(不报错,兼容客户端"清空搜索框"行为)。
func subsonicSearch3(c *gin.Context) {
	// 与 /api/v1/search 同一条多源搜索路径, 同样必须先推后写截止时间。
	extendWriteDeadline(c, searchWriteTimeout)
	query := strings.TrimSpace(c.Query("query"))
	songCount := parseIntDefault(c.Query("songCount"), 20)

	resp := newSubsonicOK()
	result := &searchResult3Body{
		Artists: []subsonicArtist{},
		Albums:  []subsonicAlbum{},
		Songs:   []subsonicChild{},
	}
	resp.SearchResult3 = result

	if query == "" {
		respondSubsonic(c, resp)
		return
	}

	// 多源并发搜索(复用现有逻辑),默认 song 类型。
	songs, _ := concurrentKeywordSearch(query, "song", defaultSourcesForSearchType("song"))

	// 同名不同歌只保留主版本的原唱标记(与 /api/v1/search 同一规则)。
	// 放在排序前: originalTopLayerName 依赖标记收敛后的结果参与排序。
	pruneSameTitleOriginals(songs, query)

	// 验活前先按综合分(本地相关+上游名次,此时无码率)预排序再裁候选 ——
	// 否则按多源 append 的任意顺序截断,相关的歌(尤其译名命中靠上游名次的)
	// 可能在验活前就被裁掉进不了结果。预排序保证最相关的优先进验活。
	sortSongsByRelevance(songs, query)
	candidates := candidateLimit(songCount)
	if len(songs) > candidates {
		songs = songs[:candidates]
	}

	// 验活:过滤死链/版权受限,只把能播的返回客户端。
	songs = liveCheckSongs(songs, 6)

	// 终排序:验活回填真实码率后,用完整综合分(同分按码率)重排。
	sortSongsByRelevance(songs, query)

	if songCount > 0 && len(songs) > songCount {
		songs = songs[:songCount]
	}

	// 聚合 artist/album(去重)。封面:用该 artist/album 下首次出现歌曲的
	// 编码 id 作 coverArt(getCoverArt 解析出在线封面 URL),否则客户端无图。
	seenArtist := make(map[string]bool)
	seenAlbum := make(map[string]bool)
	for _, s := range songs {
		child := songToSubsonicChild(s)
		result.Songs = append(result.Songs, child)
		if s.Artist != "" && !seenArtist[s.Artist] {
			seenArtist[s.Artist] = true
			globalCoverStore.put(coverStoreKey("artist", s.Artist), s.Cover)
			result.Artists = append(result.Artists, subsonicArtist{
				ID:       "artist:" + base64.RawURLEncoding.EncodeToString([]byte(s.Artist)),
				Name:     s.Artist,
				CoverArt: child.CoverArt,
			})
		}
		if s.Album != "" && !seenAlbum[s.Album] {
			seenAlbum[s.Album] = true
			globalCoverStore.put(coverStoreKey("album", s.Album), s.Cover)
			result.Albums = append(result.Albums, subsonicAlbum{
				ID:       "album:" + base64.RawURLEncoding.EncodeToString([]byte(s.Album)),
				Name:     s.Album,
				Artist:   s.Artist,
				CoverArt: child.CoverArt,
			})
		}
	}

	respondSubsonic(c, resp)
}

// relevanceScore 与前端 Download.js 的 relevanceScore 一致:
// 歌名完全相等=1000/开头=600/包含=400/否则多词命中(歌名+2 歌手+1)*50;
// 歌手也含 query 再 +80。分越高越相关。
func relevanceScore(song model.Track, query string) int {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return 0
	}
	name := strings.ToLower(song.Name)
	artist := strings.ToLower(song.Artist)
	var score int
	switch {
	case name == q:
		score = 1000
	case strings.HasPrefix(name, q):
		score = 600
	case strings.Contains(name, q):
		score = 400
	default:
		hit := 0
		for _, p := range strings.Fields(q) {
			if strings.Contains(name, p) {
				hit += 2
			} else if strings.Contains(artist, p) {
				hit++
			}
		}
		score = hit * 50
	}
	if strings.Contains(artist, q) {
		score += 80
	}
	if hasTitleAndArtistIntent(name, artist, q) {
		score += 1200
	}
	return score
}

func hasTitleAndArtistIntent(name, artist, query string) bool {
	parts := strings.Fields(query)
	if len(parts) < 2 {
		return false
	}
	titleHit := false
	artistHit := false
	for _, part := range parts {
		if part == "" {
			continue
		}
		if strings.Contains(name, part) {
			titleHit = true
		}
		if strings.Contains(artist, part) {
			artistHit = true
		}
	}
	return titleHit && artistHit
}

// upstreamRankScore 把上游源内的原始名次(Extra["_rank"])换算成分数:
// 上游第1名=600,每靠后一名减 25,封底 0。上游自身的相关性排序最懂"哪个是原唱"
// (原唱在各源搜索里通常名次靠前),故给名次较高权重;译名/别名搜索时本地字符串
// 匹配不到(relevanceScore=0),也靠这个分把上游认为相关的结果顶上来。
func upstreamRankScore(song model.Track) int {
	if song.Extra == nil {
		return 0
	}
	rank, err := strconv.Atoi(song.Extra["_rank"])
	if err != nil || rank < 0 {
		return 0
	}
	s := 600 - rank*25
	if s < 0 {
		return 0
	}
	return s
}

// coverPenalty 翻唱/演奏/改编版的降权惩罚。无"原唱"元数据时,靠歌名/艺人里的
// 特征词近似识别非原唱版本(Cover/翻唱/钢琴版/手指弹奏/演奏曲/伴奏/remix/DJ 等),
// 减分让原唱版排到这些版本前面。惩罚分调得比本地相关性档位大,确保跨档压制。
//
// ★ queryMentionsArtist 点名了该行歌手时**豁免**(2026-12-27):用户搜
// 「晚枫歌 孟子坤」时,"孟子坤"已经表达了"要听这个人的版本",此时他本人的
// DJ/改编版不该再按"他人翻唱"罚 —— 实测这些行因 -1200 压到 30 名开外,
// 而标题里塞了歌手名的他人翻唱白拿完全匹配分冲到第 2。判据复用现成的
// queryMentionsArtist(与同名收敛同一套分词),不另造规则。
func coverPenalty(song model.Track, query string) int {
	hay := strings.ToLower(song.Name + " " + song.Artist)
	exempt := queryMentionsArtist(query, song.Artist)
	// 强特征(明显非原唱):钢琴/伴奏/演奏/纯音乐/手指弹奏等,重罚。
	strongMarkers := []string{
		"cover", "翻唱", "钢琴版", "钢琴", "手指弹奏", "演奏曲", "演奏版", "伴奏",
		"纯音乐", "纯享", "remix", "dj", "重混", "改编", "口琴", "吉他版", "古筝",
		"八音盒", "music box", "instrumental", "karaoke", "伴唱",
	}
	for _, m := range strongMarkers {
		if strings.Contains(hay, m) {
			if exempt {
				return 0
			}
			return 1200 // 大于本地完全匹配档(1000),确保翻唱被压到原唱后
		}
	}
	// 弱特征:Live/现场/翻自/翻 等,轻罚。
	weakMarkers := []string{"live", "现场", "翻自", "(翻", "（翻"}
	for _, m := range weakMarkers {
		if strings.Contains(hay, m) {
			if exempt {
				return 0
			}
			return 300
		}
	}
	return 0
}

// officialBonus 正版/音质信号加分。核心用**真实码率**做跨源统一信号,避免偏袒
// 只有 QQ/网易云才产出的 has_lossless/is_paid 字段(咪咕/酷我/汽水等源不产这两个
// 字段,过去恒得 0 分 → 高码率原唱被有 has_lossless 的低码率翻唱系统性压沉)。
//   - 真实码率 ≥ 800(FLAC/无损档)→ +600
//   - 真实码率 ≥ 320(高品档)   → +300
//   - has_lossless=1(源声明无损,兜底:某些源码率字段缺失时仍认无损)→ 至少按 +600
//   - is_paid=1(付费单曲 ≈ 正版)→ 额外 +200
//
// bitrate 取 song.Bitrate(搜索结果已带回真实码率,非 0)。
func officialBonus(song model.Track) int {
	bonus := 0
	switch {
	case song.Bitrate >= 800:
		bonus = 600
	case song.Bitrate >= 320:
		bonus = 300
	}
	if song.Extra != nil {
		// 源声明无损但码率字段缺失(bonus 还没到无损档)时,兜底提到无损档。
		if song.Extra["has_lossless"] == "1" && bonus < 600 {
			bonus = 600
		}
		if song.Extra["is_paid"] == "1" {
			bonus += 200
		}
	}
	return bonus
}

// combinedScore 综合排序分 = 本地相关性 + 上游名次 + 正版/音质信号 − 翻唱惩罚。
//   - query 直接命中歌名(搜"晴天"):本地分高(1000)主导,音质信号(无损)再加固
//   - query 是译名匹配不上(搜"珍珠星的距离"):本地分=0,靠上游名次 + 音质信号——
//     原唱(码率高/有无损 +600)能跨过译名翻唱
//   - 翻唱/演奏版(歌名含 Cover/钢琴版等):重罚,排到原唱后
//
// 关键调参:
//   - 音质/正版信号(officialBonus)只对**相关结果**生效(本地命中歌名,或该源搜索
//     第1名 rank==0),避免一首歌名完全无关但码率高的歌靠音质分白白盖过相关的原唱。
//   - 无任何音质信号的"完全匹配"(疑似译名翻唱白嫖名字)本地分封顶到 600,
//     不让它靠一个译名就稳占榜首;有音质信号的完全匹配不受限。
func combinedScore(song model.Track, query string) int {
	local := relevanceScore(song, query)
	rank := upstreamRankScore(song)
	// 相关判定:歌名沾边(local>0)或本源搜索置顶(rank==0)才给音质/正版加分。
	relevant := local > 0 || isUpstreamTop(song)
	bonus := 0
	if relevant {
		bonus = officialBonus(song)
	}
	if bonus > 0 && isExactTitleMatch(song, query) && isUpstreamTop(song) {
		rank += 300
	}
	// 完全匹配(1000)但毫无音质信号 → 疑似译名翻唱白嫖,本地分降到 600。
	if local >= 1000 && bonus == 0 {
		local = 600
	}
	return local + rank + bonus - coverPenalty(song, query)
}

func isExactTitleMatch(song model.Track, query string) bool {
	return strings.EqualFold(strings.TrimSpace(song.Name), strings.TrimSpace(query))
}

// isUpstreamTop 判断该歌是否为某上游源的搜索第1名(_rank==0)。
func isUpstreamTop(song model.Track) bool {
	if song.Extra == nil {
		return false
	}
	return song.Extra["_rank"] == "0"
}

// isOriginalSong 判断该结果是否被标注为原唱(extra["is_original"]=="1")。
// 标记由 sidecar 的平台一手字段(网易 originCoverType / 酷狗 isoriginal /
// 酷我 originalsongtype)或 search_original.go 的严格反查写进 extra。
func isOriginalSong(song model.Track) bool {
	return song.Extra != nil && strings.TrimSpace(song.Extra["is_original"]) == "1"
}

// originalTopLayerName 返回本次结果集里应进入「原唱置顶层」(排序最高优先级)的歌名
// (小写、去首尾空白)。
//
// 为什么不是「标了原唱就置顶」: 多源宽松匹配会带进大量**与查询无关**、但恰好
// 被平台标为原唱的结果。实测搜「Gentleman 爱情」时酷我返回的
// 「演员 / 薛之谦」「绅士 / 薛之谦」都带 is_original=1, 无条件置顶会把它们
// 全部顶到真正的 Gentleman 原唱前面 —— 那是比不置顶更糟的错序。
//
// 判据: 歌名必须与查询词完全相等, 或是查询词开头的一段整词前缀, 且在所有结果中
// 取最长的那条:
//   - 搜「Gentleman 爱情」: 歌名「Gentleman」是查询词前缀 → 置顶; 歌名为「爱情」的
//     无关曲不是开头前缀, 不会被顶上来; 改编版「Gentleman（爱情公寓）x0.9」也不是
//     整词前缀, 留在原层级里按综合分排。
//   - 搜「Love Story」: 同时存在「Love」与「Love Story」时取更长的「Love Story」,
//     歌名为「Love」的无关原唱不会仅凭一个分词进入最高层。
//   - 搜「晴天」: 歌名与查询词完全相等, 与既有结果等价。
func originalTopLayerName(songs []model.Track, query string) string {
	trimmed := normalizeOriginalLayerText(query)
	if trimmed == "" {
		return ""
	}
	best := ""
	for _, song := range songs {
		name := normalizeOriginalLayerText(song.Name)
		if name == "" {
			continue
		}
		if name != trimmed && !strings.HasPrefix(trimmed, name+" ") {
			continue
		}
		if len([]rune(name)) > len([]rune(best)) {
			best = name
		}
	}
	return best
}

// isOriginalTopLayer 判断该结果是否为置顶候选歌名的原唱。
func isOriginalTopLayer(song model.Track, topLayerName string) bool {
	if topLayerName == "" || !isOriginalSong(song) {
		return false
	}
	return normalizeOriginalLayerText(song.Name) == topLayerName
}

// normalizeOriginalLayerText 统一大小写与空白(含全角空格), 让「Gentleman　爱情」
// 这类输入与 ASCII 空格写法按同一个前缀比较。
func normalizeOriginalLayerText(value string) string {
	return strings.ToLower(strings.Join(strings.Fields(value), " "))
}

// sortSongsByRelevance 原地排序: 原唱置顶层优先(见 originalTopLayerName),
// 层内综合分(本地相关+上游名次)降序,
// 同分按真实码率(验活回填的 Bitrate)降序(无损正版顶到翻唱前 ≈ 近似原唱置顶),
// 再同则保持稳定。
func sortSongsByRelevance(songs []model.Track, query string) {
	topLayerName := originalTopLayerName(songs, query)
	sort.SliceStable(songs, func(i, j int) bool {
		oi, oj := isOriginalTopLayer(songs[i], topLayerName), isOriginalTopLayer(songs[j], topLayerName)
		if oi != oj {
			return oi
		}
		si, sj := combinedScore(songs[i], query), combinedScore(songs[j], query)
		if si != sj {
			return si > sj
		}
		return songs[i].Bitrate > songs[j].Bitrate
	})
}

// sortSongsByPlayabilityThenRelevance 在**不破坏相关性层级**的前提下，
// 把「有会员凭据、且不需要 VIP」的结果提到前面，把「无凭据且需要 VIP」压到最后。
//
// 用户要求(2026-11):「有会员的优先排上面，无会员且需要 VIP 的往下面排」。
//
// ★ 为什么不能单纯重排 score:
//
//	combinedScore 里"搜『晴天』→ 周杰伦原唱"这类信号权重极高（本地完全匹配 1000、
//	上游置顶 +600）。如果把会员维度做成一个普通加减分项，某条无关但"可播"的结果
//	就可能盖掉真正相关的原唱 —— 那才是真的"排序不合理"。
//
// ★ 所以这里用**三级排序**：
//
//	第一级 = 可播等级（0 有凭据且免费 / 1 有凭据需 VIP / 2 无凭据免费 / 3 无凭据需 VIP）
//	第二级 = 原唱置顶层（见 originalTopLayerName；歌名与查询词完全相等或为其最长整词前缀的原唱）
//	第三级 = 原有的综合分，再按码率。
//	观测效果：会员能放的那批整体在前，原唱在其所属可播等级内排在最前，
//	但**每一批内部**仍然是相关性优先。
//
// ★ 用 SliceStable 而不是先分组再拼：分组拼接会重复一遍数组、也容易在
//
//	"等级相同但需要保留上游顺序"时出错。
func sortSongsByPlayabilityThenRelevance(songs []model.Track, query string, cookies map[string]string) {
	if len(songs) < 2 {
		return
	}
	type ranked struct {
		song     model.Track
		tier     int
		original bool
		score    int
		bitrate  int
	}
	items := make([]ranked, len(songs))
	topLayerName := originalTopLayerName(songs, query)
	for index, song := range songs {
		items[index] = ranked{
			song:     song,
			tier:     songPlayabilityTier(song, cookies),
			original: isOriginalTopLayer(song, topLayerName),
			score:    combinedScore(song, query),
			bitrate:  song.Bitrate,
		}
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].tier != items[j].tier {
			return items[i].tier < items[j].tier
		}
		if items[i].original != items[j].original {
			return items[i].original
		}
		if items[i].score != items[j].score {
			return items[i].score > items[j].score
		}
		return items[i].bitrate > items[j].bitrate
	})
	for index := range items {
		songs[index] = items[index].song
	}
}

// parseIntDefault 解析整数,失败返回默认值。
func parseIntDefault(s string, def int) int {
	if v, err := strconv.Atoi(strings.TrimSpace(s)); err == nil {
		return v
	}
	return def
}

// candidateLimit 计算验活前的候选上限:songCount 的 candidateFactor 倍
// (留出验活淘汰的余量,死链多时仍能凑够 songCount),封顶 candidateCap
// 控制总延迟(验活并发6,候选越多越接近客户端超时)。
const (
	candidateFactor = 3
	candidateCap    = 40
)

func candidateLimit(songCount int) int {
	if songCount <= 0 {
		songCount = 20
	}
	limit := songCount * candidateFactor
	if limit > candidateCap {
		limit = candidateCap
	}
	return limit
}
