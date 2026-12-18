package web

import (
	"testing"

	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

// 锁住「同名不同歌只标主版本」的规则(2026-12-13)。
//
// 每一条都对应真实数据:
//   · 网易搜「Missing my lover」: 用户要的《Missing My Lover / 瓦特》是
//     《Call your name》的改编版(originCoverType=2), 而带原唱徽章的是另一首
//     同名英文歌《Missing My Lover / Sammy Robz & The Heart Throbz》。
//   · 网易搜「童话」: 光良版与刘大拿版是两首不同作品, 都带 originCoverType=1。

// 主版本是原唱时保留主版本、收掉同名另一首的原唱标记。
func TestPruneSameTitleOriginalsKeepsCanonicalWork(t *testing.T) {
	songs := []model.Track{
		trackWith("童话", "光良", "netease", map[string]string{
			"_rank": "0", "is_original": "1", "is_original_source": "netease",
		}),
		trackWith("童话", "光良", "qq", map[string]string{
			"_rank": "2", "is_original": "1",
		}),
		trackWith("童话", "刘大拿/刘兆宇/AFMC黑子", "netease", map[string]string{
			"_rank": "7", "is_original": "1", "is_original_source": "netease",
		}),
	}

	pruned := pruneSameTitleOriginals(songs, "童话")

	if pruned != 1 {
		t.Fatalf("只应收掉刘大拿版 1 个标记, 实际 %d", pruned)
	}
	for _, index := range []int{0, 1} {
		if songs[index].Extra["is_original"] != "1" {
			t.Fatalf("主版本(光良)第 %d 行必须保留原唱标记, extra=%v", index, songs[index].Extra)
		}
	}
	if songs[2].Extra["is_original"] != "" {
		t.Fatalf("同名不同歌(刘大拿版)的原唱标记必须收掉, extra=%v", songs[2].Extra)
	}
	if _, exists := songs[2].Extra["is_original_source"]; exists {
		t.Fatalf("is_original_source 必须一并删除, extra=%v", songs[2].Extra)
	}
}

// 主版本本身不是原唱时, 同名歌下所有原唱标记都不显示。
// 复刻 Missing My Lover 的真实形态: 主版本(Vex)不是原唱, 带徽章的是同名另一首。
func TestPruneSameTitleOriginalsStripsWhenCanonicalIsNotOriginal(t *testing.T) {
	songs := []model.Track{
		trackWith("Missing My Lover", "Vex/SHaDow（影）/MerrinZephyr", "netease", map[string]string{"_rank": "0"}),
		trackWith("Missing My Lover", "Sammy Robz & The Heart Throbz", "netease", map[string]string{
			"_rank": "4", "is_original": "1",
		}),
		trackWith("Missing My Lover", "瓦特", "netease", map[string]string{"_rank": "8"}),
	}

	pruned := pruneSameTitleOriginals(songs, "Missing my lover")

	if pruned != 1 {
		t.Fatalf("应收掉同名另一首的 1 个标记, 实际 %d", pruned)
	}
	for index, song := range songs {
		if song.Extra["is_original"] != "" {
			t.Fatalf("主版本不是原唱时不应留下任何原唱标记, 第 %d 行 extra=%v", index, song.Extra)
		}
	}
}

// 用户按歌手搜索时, 指向那位歌手的主版本仍然保留标记。
func TestPruneSameTitleOriginalsHonorsArtistIntent(t *testing.T) {
	songs := []model.Track{
		trackWith("Missing My Lover", "Vex/SHaDow（影）/MerrinZephyr", "netease", map[string]string{"_rank": "0"}),
		trackWith("Missing My Lover", "Sammy Robz & The Heart Throbz", "netease", map[string]string{
			"_rank": "4", "is_original": "1",
		}),
	}

	pruned := pruneSameTitleOriginals(songs, "Missing my lover Sammy Robz")

	if pruned != 0 {
		t.Fatalf("查询点名了 Sammy Robz, 不应收掉它的标记, 实际收掉 %d 个", pruned)
	}
	if songs[1].Extra["is_original"] != "1" {
		t.Fatalf("歌手主版本应保留标记, extra=%v", songs[1].Extra)
	}
}

// 不同歌名(含 Live/伴奏后缀)不在同一组里判定, 各自保持原行为。
func TestPruneSameTitleOriginalsDoesNotGroupSuffixedTitles(t *testing.T) {
	songs := []model.Track{
		trackWith("童话", "光良", "netease", map[string]string{"_rank": "0", "is_original": "1"}),
		trackWith("童话 (Live)", "光良", "netease", map[string]string{"_rank": "3", "is_original": "1"}),
	}

	if pruned := pruneSameTitleOriginals(songs, "童话"); pruned != 0 {
		t.Fatalf("歌名不同(童话 vs 童话 (Live))不应互相收敛, 实际收掉 %d 个", pruned)
	}
	if songs[1].Extra["is_original"] != "1" {
		t.Fatalf("不同歌名的标记应原样保留, extra=%v", songs[1].Extra)
	}
}

// 同一歌手的不同写法(顺序不同)视为同一作品, 不互相收敛。
func TestPruneSameTitleOriginalsTreatsArtistOrderAsSameWork(t *testing.T) {
	songs := []model.Track{
		trackWith("孤勇者", "陈奕迅/王菲", "netease", map[string]string{"_rank": "0", "is_original": "1"}),
		trackWith("孤勇者", "王菲/陈奕迅", "qq", map[string]string{"_rank": "1", "is_original": "1"}),
	}

	if pruned := pruneSameTitleOriginals(songs, "孤勇者"); pruned != 0 {
		t.Fatalf("同一批歌手的两个写法应归为同一作品, 实际收掉 %d 个", pruned)
	}
	if songs[1].Extra["is_original"] != "1" {
		t.Fatalf("同一作品的副本应保留标记, extra=%v", songs[1].Extra)
	}
}

// 只有一个歌手组时彻底不动(既没有"不同作品", 也不该改变既有行为)。
func TestPruneSameTitleOriginalsLeavesSingleWorkAlone(t *testing.T) {
	songs := []model.Track{
		trackWith("晴天", "周杰伦", "netease", map[string]string{"_rank": "0", "is_original": "1"}),
		trackWith("晴天", "周杰伦", "qq", map[string]string{"_rank": "1"}),
		trackWith("晴天 (Live)", "周杰伦", "kugou", map[string]string{"_rank": "2"}),
	}

	if pruned := pruneSameTitleOriginals(songs, "晴天"); pruned != 0 {
		t.Fatalf("单一作品不应有任何收敛, 实际收掉 %d 个", pruned)
	}
	if songs[0].Extra["is_original"] != "1" {
		t.Fatalf("单一作品的原唱标记必须保留, extra=%v", songs[0].Extra)
	}
}

// 缺歌手的行不能充当"主版本", 否则会把有歌手信息的正确标记挤掉。
func TestPruneSameTitleOriginalsIgnoresRowsWithoutArtist(t *testing.T) {
	songs := []model.Track{
		trackWith("童话", "", "qq", map[string]string{"_rank": "0"}),
		trackWith("童话", "光良", "netease", map[string]string{"_rank": "1", "is_original": "1"}),
		trackWith("童话", "刘大拿/刘兆宇/AFMC黑子", "kuwo", map[string]string{"_rank": "5", "is_original": "1"}),
	}

	pruned := pruneSameTitleOriginals(songs, "童话")

	if pruned != 1 {
		t.Fatalf("应以光良版为主版本并收掉刘大拿版的 1 个标记, 实际 %d", pruned)
	}
	if songs[1].Extra["is_original"] != "1" {
		t.Fatalf("有歌手信息的主版本必须保留标记, extra=%v", songs[1].Extra)
	}
	if songs[2].Extra["is_original"] != "" {
		t.Fatalf("同名另一首的标记必须收掉, extra=%v", songs[2].Extra)
	}
}

// 收敛后, 被收掉标记的行不再进入「原唱置顶层」。
func TestPruneSameTitleOriginalsFeedsTopLayer(t *testing.T) {
	songs := []model.Track{
		trackWith("童话", "光良", "netease", map[string]string{"_rank": "0", "is_original": "1"}),
		trackWith("童话", "刘大拿/刘兆宇/AFMC黑子", "netease", map[string]string{"_rank": "7", "is_original": "1"}),
	}

	pruneSameTitleOriginals(songs, "童话")
	topLayerName := originalTopLayerName(songs, "童话")

	if !isOriginalTopLayer(songs[0], topLayerName) {
		t.Fatal("主版本(光良)应保留原唱标记并进入置顶层")
	}
	if isOriginalTopLayer(songs[1], topLayerName) {
		t.Fatal("被收掉标记的同名另一首不得再进入原唱置顶层")
	}
}

// 单字歌手不得被当作查询点名的意图：单字母/单字会命中任意含该字符的查询词
// (如歌手 "O" 匹配查询 "Love Story" 里的 o)，否则会把无关分组当成主版本。
func TestPruneSameTitleOriginalsIgnoresSingleCharArtistIntent(t *testing.T) {
	songs := []model.Track{
		trackWith("Love Story", "Taylor Swift", "netease", map[string]string{
			"_rank": "0", "is_original": "1",
		}),
		trackWith("Love Story", "O", "kuwo", map[string]string{
			"_rank": "4", "is_original": "1",
		}),
	}

	pruned := pruneSameTitleOriginals(songs, "Love Story")

	if pruned != 1 {
		t.Fatalf("应以综合分最高的 Taylor Swift 为主版本并收掉 O 的 1 个标记, 实际收掉 %d 个", pruned)
	}
	if songs[0].Extra["is_original"] != "1" {
		t.Fatalf("主版本的原唱标记必须保留, extra=%v", songs[0].Extra)
	}
	if songs[1].Extra["is_original"] != "" {
		t.Fatalf("单字歌手不应靠查询意图成为主版本, 其标记必须收掉, extra=%v", songs[1].Extra)
	}
}

// 空查询(理论上不会走到)时不做任何改动。
func TestPruneSameTitleOriginalsNoQuery(t *testing.T) {
	songs := []model.Track{
		trackWith("童话", "光良", "netease", map[string]string{"_rank": "0", "is_original": "1"}),
		trackWith("童话", "刘大拿/刘兆宇/AFMC黑子", "netease", map[string]string{"_rank": "7", "is_original": "1"}),
	}

	if pruned := pruneSameTitleOriginals(songs, "  "); pruned != 0 {
		t.Fatalf("空查询不应改动, 实际收掉 %d 个", pruned)
	}
}
