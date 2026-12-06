package web

import (
	"testing"

	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

// 这些用例锁住 search_original.go 的三条纪律:
//  1. 只标"原唱", 绝不标"翻唱";
//  2. 严格匹配(歌名+歌手完全相等), 不命中留空;
//  3. 本源自带的标记不被反查覆盖(平台的是一手标注, 更可信)。

func trackWith(name, artist, source string, extra map[string]string) model.Track {
	return model.Track{Name: name, Artist: artist, Source: source, ID: name + ":" + artist, Extra: extra}
}

func TestAnnotateOriginalsStrictMatchOnly(t *testing.T) {
	songs := []model.Track{
		trackWith("晴天", "周杰伦", "qq", nil),        // 应命中
		trackWith("晴天", "蓝心羽", "qq", nil),        // 歌手不同 → 留空
		trackWith("晴天 (Live)", "周杰伦", "qq", nil), // 歌名不同 → 留空
	}
	lookup := func(keyword string) ([]model.Track, error) {
		// 模拟网易真实返回: 只有「晴天 / 周杰伦」被标为原唱。
		return []model.Track{
			trackWith("晴天", "周杰伦", "netease", map[string]string{"is_original": "1"}),
			trackWith("晴天", "蓝心羽", "netease", map[string]string{}), // 未标原唱
		}, nil
	}
	annotated := annotateOriginals(songs, lookup)
	if annotated != 1 {
		t.Fatalf("只应补 1 首, 实际 %d", annotated)
	}
	if songs[0].Extra["is_original"] != "1" {
		t.Fatalf("《晴天/周杰伦》应被标为原唱, extra=%v", songs[0].Extra)
	}
	if songs[1].Extra["is_original"] != "" {
		t.Fatalf("《晴天/蓝心羽》不是原唱, 不应标, extra=%v", songs[1].Extra)
	}
	if songs[2].Extra["is_original"] != "" {
		t.Fatalf("《晴天(Live)/周杰伦》歌名不同, 不应标, extra=%v", songs[2].Extra)
	}
}

// 真机反例: 反查「晴天 周杰伦」时网易第一条返回的是别人翻唱的
// 「晴天 (原唱 周杰伦) / RyaVocal」——若放宽匹配就会把翻唱当原唱。
func TestAnnotateOriginalsIgnoresLookalikeCovers(t *testing.T) {
	songs := []model.Track{trackWith("晴天", "周杰伦", "qq", nil)}
	lookup := func(keyword string) ([]model.Track, error) {
		return []model.Track{
			// 歌名里带"原唱"字样、且是翻唱 —— 严格匹配必须把它挡掉
			trackWith("晴天 (原唱 周杰伦)", "RyaVocal", "netease",
				map[string]string{"is_original": "1"}),
			// 同名但歌手是别人
			trackWith("晴天", "舟子", "netease", map[string]string{"is_original": "1"}),
		}, nil
	}
	if annotated := annotateOriginals(songs, lookup); annotated != 0 {
		t.Fatalf("这些都不是《晴天/周杰伦》本身, 不应补标记, 实际补了 %d 首", annotated)
	}
	if songs[0].Extra["is_original"] != "" {
		t.Fatalf("不应被相似结果误标, extra=%v", songs[0].Extra)
	}
}

// 本源自带的标记(网易/酷狗/酷我直接给的)不能被反查覆盖, 也不该触发反查。
func TestAnnotateOriginalsKeepsNativeMarksAndSkipsLookup(t *testing.T) {
	songs := []model.Track{
		trackWith("孤勇者", "陈奕迅", "netease", map[string]string{"is_original": "1"}),
		trackWith("孤勇者", "冯提莫", "kuwo", map[string]string{}),
	}
	called := 0
	lookup := func(keyword string) ([]model.Track, error) {
		called++
		return nil, nil
	}
	annotateOriginals(songs, lookup)
	if songs[0].Extra["is_original"] != "1" {
		t.Fatalf("本源自带标记应原样保留, extra=%v", songs[0].Extra)
	}
	// 只有未标记的那首需要反查;这里断言"确实发起了反查", 但总数不该是 2。
	if called == 0 {
		t.Fatal("未标记的歌应该触发反查")
	}
	if called > 1 {
		t.Fatalf("同一歌名应去重成 1 次反查, 实际 %d 次", called)
	}
}

// 歌手串必须完全相等:合唱版不能被当成独唱版。
//
// ★ 这里依赖既有共享函数 splitArtistTokens(track_identity.go)。它按"是否含东亚字符"
// 分档: 中文歌手用 / 直接切; 纯西文的 / 要求两侧有空格才切。所以「A/B」算一个 token,
// 「陈奕迅/王菲」算两个 —— 这是那个函数**既有**的、被歌词检索依赖的行为,
// 本模块只消费不修改(改它会影响 artistMatches 的语义)。
func TestSameArtistExactly(t *testing.T) {
	cases := []struct {
		left, right string
		want        bool
		why         string
	}{
		{"周杰伦", "周杰伦", true, "完全相同"},
		{"周杰伦", "周杰倫", false, "繁简不同, 不认"},
		{"陈奕迅/王菲", "陈奕迅", false, "合唱 vs 独唱, 不能放过"},
		{"陈奕迅", "陈奕迅/王菲", false, "独唱 vs 合唱, 同样不能放过"},
		{"陈奕迅/王菲", "王菲/陈奕迅", true, "同一批人, 顺序不同 → 认"},
		{"A/B", "B/A", false, "纯西文无空格斜杠不切分(既有函数行为), 故判不等"},
		{"", "周杰伦", false, "空串不匹配"},
		{"周杰伦", "", false, "空串不匹配"},
	}
	for _, c := range cases {
		if got := sameArtistExactly(c.left, c.right); got != c.want {
			t.Errorf("sameArtistExactly(%q, %q) = %v, 期望 %v(%s)",
				c.left, c.right, got, c.want, c.why)
		}
	}
}

// 反查失败不能影响搜索: 出错的源当作"没查到", 其余照常。
func TestAnnotateOriginalsLookupErrorIsNonFatal(t *testing.T) {
	songs := []model.Track{trackWith("晴天", "周杰伦", "qq", nil)}
	lookup := func(keyword string) ([]model.Track, error) {
		return nil, errOriginalLookupUnavailable
	}
	if annotated := annotateOriginals(songs, lookup); annotated != 0 {
		t.Fatalf("反查失败时应补 0 首, 实际 %d", annotated)
	}
	if songs[0].Extra["is_original"] != "" {
		t.Fatal("反查失败不应写入任何标记")
	}
}

// 没有任何未标记的歌时, 不应发起任何反查(避免空跑上游)。
func TestAnnotateOriginalsSkipsWhenAllMarked(t *testing.T) {
	songs := []model.Track{
		trackWith("晴天", "周杰伦", "netease", map[string]string{"is_original": "1"}),
		trackWith("晴天", "蓝心羽", "kugou", map[string]string{"is_original": "1"}),
	}
	called := false
	annotateOriginals(songs, func(string) ([]model.Track, error) {
		called = true
		return nil, nil
	})
	if called {
		t.Fatal("全部已有标记时不应发起反查")
	}
}
