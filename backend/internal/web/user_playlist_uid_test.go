package web

import "testing"

// normalizeUserPlaylistUID 的口径全部来自真实链接形态(2026-12 实测):
//   - 网易用户主页 https://music.163.com/user/home?id=639943
//   - 网易带 hash 的主页 https://music.163.com/#/user/home?id=639943
//     (★ id 在 fragment 里,只读 RawQuery 会解析不到)
//   - QQ 用户主页 https://y.qq.com/n/ryqq_v2/profile?uin=3413833718
//
// 歌单链接必须被拒绝:它们的查询串里也有数字 id,拿来当 uid 会静默查错人。
func TestNormalizeUserPlaylistUID(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  string
	}{
		{name: "空输入表示看自己", input: "", want: ""},
		{name: "纯数字", input: "639943", want: "639943"},
		{name: "两侧空白", input: "  639943  ", want: "639943"},
		{name: "网易主页", input: "https://music.163.com/user/home?id=639943", want: "639943"},
		{name: "网易 hash 主页", input: "https://music.163.com/#/user/home?id=639943", want: "639943"},
		{name: "网易无协议主页", input: "music.163.com/user/home?id=639943", want: "639943"},
		{name: "QQ 主页", input: "https://y.qq.com/n/ryqq_v2/profile?uin=3413833718", want: "3413833718"},
		{name: "QQ 旧版主页", input: "https://y.qq.com/n/ryqq/profile?uin=3413833718", want: "3413833718"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			got, err := normalizeUserPlaylistUID(testCase.input)
			if err != nil {
				t.Fatalf("normalize(%q) error: %v", testCase.input, err)
			}
			if got != testCase.want {
				t.Fatalf("normalize(%q)=%q, want %q", testCase.input, got, testCase.want)
			}
		})
	}
}

func TestNormalizeUserPlaylistUIDRejectsNonUserInput(t *testing.T) {
	cases := []struct {
		name  string
		input string
	}{
		{name: "非数字", input: "abc"},
		{name: "加密 uin", input: "oi4zNKckowE57z**"},
		{name: "网易歌单链接", input: "https://music.163.com/playlist?id=2218171336"},
		{name: "网易 hash 歌单链接", input: "https://music.163.com/#/playlist?id=2218171336"},
		{name: "QQ 歌单链接", input: "https://y.qq.com/n/ryqq/playlist/9795841986"},
		{name: "网易专辑链接", input: "https://music.163.com/album?id=2866725"},
		{name: "主页但查询串无数字 id", input: "https://music.163.com/user/home?foo=bar"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got, err := normalizeUserPlaylistUID(testCase.input); err == nil {
				t.Fatalf("normalize(%q)=%q, want error", testCase.input, got)
			}
		})
	}
}
