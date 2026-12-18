package web

import (
	"log"
	"os"
	"path/filepath"
	"strings"

	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

// 服务器副本优先是 2026-07 的设计:有本地文件时不再回源,避免在线地址过期、
// 也让 Web 播放与界面「服务器」状态指向同一份真实文件。
//
// 但它当初没有比较音质,于是留下一个死角:某首歌在还没有会员/无损凭证时被
// 自动下载落盘成 128k mp3,之后账号升级、在线源已经能给 FLAC,Web 仍会永远
// 播那份旧的低码率文件 —— 列表标签来自对**在线源**的 inspect(显示"无损"),
// 耳朵听到的却是磁盘上的有损副本。这里的门控就是补上这一次比较。
//
// 判定必须保守:只有拿到"磁盘是有损、在线明确声称无损"这种正面证据才改用在线源;
// 其余情况(含拿不到扩展名、在线没声明无损但码率不明)一律沿用副本,不额外回源。

// lossyStreamExtensions 是明确有损的扩展名集合。无损扩展名走 core 的同一份口径。
var lossyStreamExtensions = map[string]struct{}{
	"mp3": {}, "aac": {}, "m4a": {}, "ogg": {}, "oga": {}, "opus": {}, "wma": {},
}

func streamExtensionFromRelPath(relPath string) string {
	return strings.ToLower(strings.TrimPrefix(filepath.Ext(strings.TrimSpace(relPath)), "."))
}

func isLossyStreamExtension(extension string) bool {
	_, ok := lossyStreamExtensions[strings.ToLower(strings.TrimSpace(extension))]
	return ok
}

// trackClaimsLossless: 在线源是否明确声明这首能拿到无损。
// has_lossless 由 provider sidecar 在解析出真实下载地址后写入(见 app.py 的
// song_to_payload 与 netease_source/qq_source 的实现)。
func trackClaimsLossless(track *model.Track) bool {
	if track == nil {
		return false
	}
	return strings.TrimSpace(track.Extra["has_lossless"]) == "1"
}

// losslessCopyMinBitrateKbps 与前端「码率 >= 800kbps 视为无损」同一口径。
// 无扩展名可靠判断时(如 bilibili flac 档的容器仍是 m4a), 用文件体积 ÷ 时长
// 估算码率, 达到这个量级就按无损副本保留。
const losslessCopyMinBitrateKbps = 800

// serverCopyLooksLossless 用文件大小与曲目时长估算磁盘副本码率, 判断它是否已经是
// 无损级(典型 m4a 无损档 1000~3000kbps; 有损 m4a/mp3 128~320kbps)。
// 缺文件、缺时长或无法读取时返回 false(调用方保持既有保守行为)。
func serverCopyLooksLossless(relPath string, track *model.Track) bool {
	if track == nil || track.Duration <= 0 {
		return false
	}
	info, err := os.Stat(filepath.Join(localMusicDownloadDir(), relPath))
	if err != nil || info.Size() <= 0 {
		return false
	}
	kbps := info.Size() * 8 / int64(track.Duration) / 1000
	return kbps >= losslessCopyMinBitrateKbps
}

// shouldStreamFromServerCopy 决定 stream=1 时是否直接发磁盘副本(而非回源)。
// 返回 false 表示"应该先试在线源",调用方必须准备在线失败后回退到副本。
func shouldStreamFromServerCopy(relPath string, track *model.Track) bool {
	extension := streamExtensionFromRelPath(relPath)
	if !isLossyStreamExtension(extension) {
		// 无损副本(或无法判定的扩展名)保持原有优先语义。
		return true
	}
	if trackClaimsLossless(track) {
		// 无损档也可能是 m4a 容器(bilibili flac 档容器实测是 m4a): 光看扩展名会把
		// 已经落盘的无损副本当"有损"每次回源。有体积+时长时按估算码率区分。
		return serverCopyLooksLossless(relPath, track)
	}
	return true
}

// logStreamCopyBypass 在为了音质而放弃使用副本时留一条可巡检的记录。
func logStreamCopyBypass(track *model.Track, relPath string) {
	if track == nil {
		return
	}
	log.Printf("[stream] 副本为有损(%s),在线源声明无损,改走在线 source=%q id=%q rel=%q",
		streamExtensionFromRelPath(relPath), track.Source, track.ID, relPath)
}
