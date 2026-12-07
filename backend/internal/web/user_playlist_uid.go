package web

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// 平台用户 ID 只接受纯数字:网易 uid 与 QQ uin 都是数字,两个上游接口
// (网易 /api/user/playlist、QQ fcg_user_created_diss)也只接受数字。
// QQ 的加密 uin(如 oi4zNKckowE57z**)在 fcg_user_created_diss 上不可用,
// 宁可在入口 400,也不要把任意字符串拼进上游 URL。
var userPlaylistUIDPattern = regexp.MustCompile(`^[0-9]{1,24}$`)

// normalizeUserPlaylistUID 把「用户 ID 或用户主页链接」规范成纯数字 uid。
//
// 支持的主页链接形态(2026-12 实测):
//   - 网易: https://music.163.com/user/home?id=639943
//     https://music.163.com/#/user/home?id=639943  ← id 在 hash fragment 里,
//     所以必须连 fragment 里的查询串一起看,只读 RawQuery 会漏。
//   - QQ:   https://y.qq.com/n/ryqq_v2/profile?uin=3413833718
//
// 空输入返回 ("", nil) —— 表示"看我自己的歌单";非空但解析不出数字才报错。
func normalizeUserPlaylistUID(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", nil
	}
	if userPlaylistUIDPattern.MatchString(value) {
		return value, nil
	}
	if !strings.Contains(value, "://") {
		value = "https://" + strings.TrimPrefix(value, "//")
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" {
		return "", fmt.Errorf("请填写数字用户 ID 或用户主页链接")
	}
	// 歌单/专辑/歌曲链接的查询串里也有数字 id(如网易 /playlist?id=...),
	// 直接当 uid 用会去查"编号恰好相同的用户",结果看起来像"TA 没有歌单"。
	// 明确拒绝,并告诉用户该填哪种链接。
	lowered := strings.ToLower(parsed.Path + "#" + parsed.Fragment)
	for _, marker := range []string{"/playlist", "/album", "/song", "albumdetail", "songdetail"} {
		if strings.Contains(lowered, marker) {
			return "", fmt.Errorf("这是歌单/专辑/歌曲链接,请填写用户主页链接或用户 ID")
		}
	}
	for _, query := range userPlaylistLinkQueries(parsed) {
		for _, key := range []string{"id", "uin", "uid"} {
			if candidate := strings.TrimSpace(query.Get(key)); userPlaylistUIDPattern.MatchString(candidate) {
				return candidate, nil
			}
		}
	}
	return "", fmt.Errorf("链接里没有找到数字用户 ID,请直接填写用户 ID")
}

func userPlaylistLinkQueries(parsed *url.URL) []url.Values {
	queries := []url.Values{parsed.Query()}
	if index := strings.Index(parsed.Fragment, "?"); index >= 0 {
		if fragmentQuery, err := url.ParseQuery(parsed.Fragment[index+1:]); err == nil {
			queries = append(queries, fragmentQuery)
		}
	}
	return queries
}
