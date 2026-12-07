package model

// Track is the provider-neutral audio item consumed by Melodex services.
// JSON names are the public API contract and intentionally remain stable.
type Track struct {
	Extra     map[string]string `json:"extra,omitempty"`
	Size      int64             `json:"size"`
	Duration  int               `json:"duration"`
	Bitrate   int               `json:"bitrate"`
	ID        string            `json:"id"`
	Source    string            `json:"source"`
	Name      string            `json:"name"`
	Artist    string            `json:"artist"`
	Album     string            `json:"album"`
	AlbumID   string            `json:"album_id"`
	URL       string            `json:"url"`
	Cover     string            `json:"cover"`
	Link      string            `json:"link"`
	Ext       string            `json:"ext"`
	IsInvalid bool              `json:"is_invalid,omitempty"`
	IsVIP     bool              `json:"is_vip,omitempty"`
}

// RemoteCollection represents an album or playlist owned by a provider.
type RemoteCollection struct {
	Extra       map[string]string `json:"extra,omitempty"`
	TrackCount  int               `json:"track_count"`
	PlayCount   int               `json:"play_count"`
	ID          string            `json:"id"`
	Source      string            `json:"source"`
	Name        string            `json:"name"`
	Creator     string            `json:"creator"`
	Description string            `json:"description"`
	Cover       string            `json:"cover"`
	Link        string            `json:"link"`
}

// RemoteCategory groups provider collections for browse endpoints.
type RemoteCategory struct {
	Extra  map[string]string `json:"extra,omitempty"`
	Count  int               `json:"count"`
	Hot    bool              `json:"hot,omitempty"`
	ID     string            `json:"id"`
	Source string            `json:"source"`
	Name   string            `json:"name"`
	Group  string            `json:"group"`
}

// RemoteUser 是平台上的一个用户, 只用于「按昵称找到用户 ID」。
//
// 2026-12 真实探测: 网易 web 搜索 type=1002 能按昵称命中用户
// (「伤心的律师」→ userId=470170473); QQ 音乐没有公开的用户搜索
// (musicu 各 search_type 的 body.user.list 恒为空), 只能填数字 uin。
type RemoteUser struct {
	UserID        string `json:"user_id"`
	Nickname      string `json:"nickname"`
	Avatar        string `json:"avatar"`
	PlaylistCount int    `json:"playlist_count"`
}
