package core

import (
	"reflect"
	"testing"
)

// FMA / Internet Archive 是 2026-12 新增的公开 CC / 公有领域音源(sidecar 原生实现)。
//
// 它们与登录会员体系无关, 常有真 FLAC, 是"合法无损来源"里成本最低的两个。
// 这组测试锁住四件事:
//   - 必须出现在全部源名单与默认扇出里(前端没有源勾选 UI, 不进默认就用不到);
//   - 必须被 bridge 白名单放行, 否则 GetSearchFunc/GetDownloadFunc 返回 nil;
//   - 必须走"按 ID 取址"(搜索结果 url 可为空, 靠 /v1/resolve 解析);
//   - 链接识别与原始链接生成不能把它们当未知源。
func TestFMASourcesAreWired(t *testing.T) {
	newSources := []string{"fma", "internetarchive"}

	all := GetAllSourceNames()
	defaults := GetDefaultSourceNames()
	for _, source := range newSources {
		if !containsString(all, source) {
			t.Fatalf("%q 必须出现在全部源名单里, got %v", source, all)
		}
		if !containsString(defaults, source) {
			t.Fatalf("%q 必须出现在默认搜索扇出里(前端没有源勾选 UI), got %v", source, defaults)
		}
		if !providerBridgeSupports(source) {
			t.Fatalf("%q 未被 providerBridgeSources 放行", source)
		}
		if _, ok := providerResolveByIDSources[source]; !ok {
			t.Fatalf("%q 必须走按 ID 取址(搜索结果 URL 可为空)", source)
		}
		if GetSearchFunc(source) == nil {
			t.Fatalf("GetSearchFunc(%q) = nil", source)
		}
		if GetDownloadFunc(source) == nil {
			t.Fatalf("GetDownloadFunc(%q) = nil", source)
		}
		if GetSourceDescription(source) == "未知音乐源" {
			t.Fatalf("GetSourceDescription(%q) 未登记", source)
		}
	}
}

func TestFMALinksAndDetection(t *testing.T) {
	// fma 的歌曲 id 就是曲目页 URL: 原始链接必须原样返回, 不能套模板。
	page := "https://freemusicarchive.org/music/Normal_Love/Survival_Tricks/02_Electrolytes_in_the_Brine/"
	if got := GetOriginalLink("fma", page, "song"); got != page {
		t.Fatalf("fma original link = %q, want %q", got, page)
	}
	if got := GetOriginalLink("fma", "not-a-url", "song"); got != "" {
		t.Fatalf("fma 非 URL id 应返回空, got %q", got)
	}

	// internetarchive 的歌曲 id 是 identifier/文件名, 详情页只取 identifier。
	if got := GetOriginalLink("internetarchive", "20k113/song.mp3", "song"); got != "https://archive.org/details/20k113" {
		t.Fatalf("internetarchive original link = %q", got)
	}

	cases := []struct{ link, want string }{
		{"https://freemusicarchive.org/music/x/y", "fma"},
		{"https://archive.org/details/20k113", "internetarchive"},
	}
	for _, tc := range cases {
		if got := DetectSource(tc.link); got != tc.want {
			t.Fatalf("DetectSource(%q) = %q, want %q", tc.link, got, tc.want)
		}
	}
}

// 默认扇出的顺序不是随便改的: 主力源(qq/netease)必须在最前面, 搜索层靠
// searchPrimarySources 判断"主力源齐了就可以早退"。新源只能追加在后面。
func TestNewSourcesDoNotDisplacePrimarySources(t *testing.T) {
	defaults := GetDefaultSourceNames()
	wantPrefix := []string{"netease", "qq"}
	if !reflect.DeepEqual(defaults[:len(wantPrefix)], wantPrefix) {
		t.Fatalf("默认源前两位 = %v, want %v", defaults[:len(wantPrefix)], wantPrefix)
	}
}

func containsString(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}
