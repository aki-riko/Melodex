package web

import (
	"os"
	"strings"
	"testing"
)

func readTestSource(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("读取 %s 失败: %v", name, err)
	}
	return string(data)
}

// displaySongName 是全后端唯一的歌名展示出口(见 collection_service.go 注释)。
// 本测试锁住: ① 清洗规则与 provider 侧 bilibili_display_name 一致;
// ② 只对 bilibili 生效; ③ 退化输入保留原名。
func TestDisplaySongName(t *testing.T) {
	cases := []struct {
		source, name, want string
	}{
		// 实测形态(2026-12-17 生产截图与 saved_songs 存量数据)。
		{"bilibili", "《蜂与你》纯享版-studio_video_1793156438498.mp4", "《蜂与你》纯享版"},
		{"bilibili", "（纯净版）《起蜂了》迪仔三角洲-studio_video_1797265164081.mp4", "（纯净版）《起蜂了》迪仔三角洲"},
		// 分隔符在前/在后的两种导出形态都要剥。
		{"bilibili", "某歌-studio_video_123-纯享版", "某歌纯享版"},
		{"bilibili", "某歌.MP4", "某歌"},
		// 干净名字不动。
		{"bilibili", "Take Me Hand", "Take Me Hand"},
		// 其他源一律不动(含带 .mp4 的合法歌名)。
		{"netease", "某歌-studio_video_123.mp4", "某歌-studio_video_123.mp4"},
		{"qq", "某歌.MP4", "某歌.MP4"},
		{"local", "某歌.mp4", "某歌.mp4"},
		// 退化输入保留原名, 不得出空名。
		{"bilibili", "-studio_video_123", "-studio_video_123"},
		{"bilibili", "", ""},
	}
	for _, c := range cases {
		if got := displaySongName(c.source, c.name); got != c.want {
			t.Errorf("displaySongName(%q, %q) = %q, want %q", c.source, c.name, got, c.want)
		}
	}
}

// 歌单/最近播放/收藏/下载状态的响应构造都必须经过 displaySongName ——
// 静态断言锁住接线, 防止以后新增响应路径时漏掉(上次就是漏了歌单被用户抓出)。
func TestDisplayNameWiredIntoResponses(t *testing.T) {
	checks := map[string][]string{
		"collection_service.go": {"displaySongName(row.Source, row.Name)", "displaySongName(track.Source, track.Name)"},
		"play_history.go":       {"displaySongName(r.Source, r.Name)"},
		"subsonic_search.go":    {"displaySongName(song.Source, song.Name)"},
		"search_suggestions.go": {"displaySongName(song.Source, song.Name)"},
	}
	for file, needles := range checks {
		source := readTestSource(t, file)
		for _, needle := range needles {
			if !strings.Contains(source, needle) {
				t.Errorf("%s 缺少接线: %s", file, needle)
			}
		}
	}
}
