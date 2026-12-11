package web

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/aki-riko/Melodex/backend/core"
	"github.com/aki-riko/Melodex/backend/internal/fileutil"
	"github.com/aki-riko/Melodex/backend/internal/provider/model"
	"github.com/dhowden/tag"
	"github.com/gin-gonic/gin"
)

func saveUploadedLocalMusic(file *multipart.FileHeader) (*localMusicTrack, error) {
	filename, err := sanitizeLocalMusicUploadName(file.Filename)
	if err != nil {
		return nil, err
	}
	root, err := prepareLocalUploadDirectory(localMusicDownloadDir())
	if err != nil {
		return nil, err
	}

	source, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer source.Close()

	destination, destinationPath, err := createUniqueLocalMusicFile(root, filename)
	if err != nil {
		return nil, err
	}
	copyErr := func() error {
		defer destination.Close()
		_, err := io.Copy(destination, io.LimitReader(source, localMusicMaxUploadBytes+1))
		return err
	}()
	if copyErr != nil {
		_ = os.Remove(destinationPath)
		return nil, copyErr
	}
	info, err := os.Stat(destinationPath)
	if err != nil || info.Size() > localMusicMaxUploadBytes {
		_ = os.Remove(destinationPath)
		if err != nil {
			return nil, err
		}
		return nil, errors.New("文件过大,单个上传上限 200MB")
	}

	track, err := buildLocalMusicTrack(root, destinationPath)
	if err != nil {
		_ = os.Remove(destinationPath)
		return nil, err
	}
	invalidateLocalMusicScanCache()
	return track, nil
}

func prepareLocalUploadDirectory(directory string) (string, error) {
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return "", fmt.Errorf("create local music directory: %w", err)
	}
	return filepath.Abs(directory)
}

func createUniqueLocalMusicFile(dir, filename string) (*os.File, string, error) {
	ext := filepath.Ext(filename)
	base := strings.TrimSuffix(filename, ext)
	for sequence := 0; sequence < 10_000; sequence++ {
		name := filename
		if sequence > 0 {
			name = fmt.Sprintf("%s (%d)%s", base, sequence, ext)
		}
		path := filepath.Join(dir, name)
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		return file, path, err
	}
	return nil, "", errors.New("无法为上传文件分配唯一文件名")
}

func sanitizeLocalMusicUploadName(name string) (string, error) {
	name = filepath.Base(strings.ReplaceAll(strings.TrimSpace(name), "\\", "/"))
	ext := strings.ToLower(filepath.Ext(name))
	if _, ok := localMusicAudioExts[ext]; !ok {
		return "", errors.New("仅支持 mp3、flac、m4a、ogg、wav、wma、aac 音频文件")
	}
	base := strings.TrimSpace(fileutil.SanitizeFilename(strings.TrimSuffix(name, filepath.Ext(name))))
	if base == "" {
		base = "local-music"
	}
	return base + ext, nil
}

type localProbeResult struct {
	Album    string
	Artist   string
	Title    string
	Bitrate  int
	Duration int
}

type localProbePayload struct {
	Streams []localProbeStream `json:"streams"`
	Format  localProbeStream   `json:"format"`
}

type localProbeStream struct {
	Tags      map[string]string `json:"tags"`
	CodecType string            `json:"codec_type"`
	Duration  string            `json:"duration"`
	BitRate   string            `json:"bit_rate"`
}

func probeLocalMusicTrack(track *localMusicTrack) (*localProbeResult, error) {
	audioPath, err := localProbeAudioPath(track)
	if err != nil {
		return nil, err
	}
	output, err := runLocalMusicProbe(audioPath)
	if err != nil {
		return nil, err
	}
	var payload localProbePayload
	if err := json.Unmarshal(output, &payload); err != nil {
		return nil, err
	}
	result := probeResultFromStream(payload.Format)
	for _, stream := range payload.Streams {
		if stream.CodecType != "audio" {
			continue
		}
		mergeProbeResult(result, probeResultFromStream(stream))
		break
	}
	return result, nil
}

func localProbeAudioPath(track *localMusicTrack) (string, error) {
	if track == nil {
		return "", errors.New("empty local music track")
	}
	path := strings.TrimSpace(track.absPath)
	if path == "" {
		return "", errors.New("empty local music track")
	}
	return path, nil
}

func runLocalMusicProbe(audioPath string) ([]byte, error) {
	ffprobe, err := core.ResolveFFprobePath()
	if err != nil {
		return nil, err
	}
	command := exec.Command(
		ffprobe, "-v", "quiet", "-print_format", "json",
		"-show_format", "-show_streams", audioPath,
	)
	return command.Output()
}

func probeResultFromStream(stream localProbeStream) *localProbeResult {
	return &localProbeResult{
		Duration: secondsFromProbe(stream.Duration),
		Bitrate:  kbpsFromProbe(stream.BitRate),
		Title:    probeTag(stream.Tags, "title"),
		Artist:   probeTag(stream.Tags, "artist"),
		Album:    probeTag(stream.Tags, "album"),
	}
}

func mergeProbeResult(target, fallback *localProbeResult) {
	if target.Duration <= 0 {
		target.Duration = fallback.Duration
	}
	if target.Bitrate <= 0 {
		target.Bitrate = fallback.Bitrate
	}
	if target.Title == "" {
		target.Title = fallback.Title
	}
	if target.Artist == "" {
		target.Artist = fallback.Artist
	}
	if target.Album == "" {
		target.Album = fallback.Album
	}
}

func applyLocalProbeResult(track *localMusicTrack, probe *localProbeResult) {
	if track == nil || probe == nil {
		return
	}
	if track.Extra == nil {
		track.Extra = map[string]string{}
	}
	if probe.Duration > 0 {
		track.Duration = probe.Duration
		storeProbeNumber(track.Extra, "duration", probe.Duration)
	}
	setMissingMetadata(track, "title", strings.TrimSpace(probe.Title))
	setMissingMetadata(track, "artist", strings.TrimSpace(probe.Artist))
	setMissingMetadata(track, "album", strings.TrimSpace(probe.Album))
	if probe.Bitrate > 0 {
		storeProbeNumber(track.Extra, "bitrate", probe.Bitrate)
	}
}

func storeProbeNumber(extra map[string]string, name string, value int) {
	extra[name] = strconv.Itoa(value)
}

func secondsFromProbe(raw string) int {
	seconds, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || seconds <= 0 {
		return 0
	}
	return int(seconds + 0.5)
}

func kbpsFromProbe(raw string) int {
	bitsPerSecond, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || bitsPerSecond <= 0 {
		return 0
	}
	return int(bitsPerSecond / 1000)
}

func probeTag(tags map[string]string, wanted string) string {
	for name, value := range tags {
		if strings.EqualFold(strings.TrimSpace(name), wanted) {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func localMusicSidecarFile(audioPath string, extensions []string) (string, string, bool) {
	if path, ext, ok := localMusicExactSidecarFile(audioPath, extensions); ok {
		return path, ext, true
	}
	baseName := strings.TrimSuffix(filepath.Base(audioPath), filepath.Ext(audioPath))
	entries, err := os.ReadDir(filepath.Dir(audioPath))
	if err != nil {
		return "", "", false
	}
	allowed := make(map[string]struct{}, len(extensions))
	for _, ext := range extensions {
		allowed[strings.ToLower(ext)] = struct{}{}
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		if _, ok := allowed[ext]; !ok {
			continue
		}
		candidateBase := strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name()))
		if strings.EqualFold(candidateBase, baseName) {
			return filepath.Join(filepath.Dir(audioPath), entry.Name()), ext, true
		}
	}
	return "", "", false
}

func localMusicExactSidecarFile(audioPath string, extensions []string) (string, string, bool) {
	base := strings.TrimSuffix(audioPath, filepath.Ext(audioPath))
	for _, ext := range extensions {
		candidate := base + ext
		if isRegularLocalAsset(candidate) {
			return candidate, ext, true
		}
	}
	return "", "", false
}

func isRegularLocalAsset(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func readLocalMusicPicture(audioPath string) (*tag.Picture, error) {
	metadata, err := readLocalTag(audioPath)
	if err != nil {
		return nil, err
	}
	return metadata.Picture(), nil
}

func readLocalTag(audioPath string) (tag.Metadata, error) {
	file, err := os.Open(audioPath)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return tag.ReadFrom(file)
}

func readLocalMusicLyrics(audioPath string) (string, error) {
	file, err := os.Open(audioPath)
	if err != nil {
		return "", err
	}
	metadata, metadataErr := tag.ReadFrom(file)
	_ = file.Close()
	if metadataErr == nil {
		if lyrics := strings.TrimSpace(metadata.Lyrics()); lyrics != "" {
			return lyrics, nil
		}
	}
	return readSidecarLocalLyrics(audioPath)
}

func readSidecarLocalLyrics(audioPath string) (string, error) {
	path, _, found := localMusicSidecarFile(audioPath, localMusicLyricExts)
	if !found {
		return "", errors.New("local lyric not found")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read local lyric: %w", err)
	}
	if lyrics := strings.TrimSpace(string(data)); lyrics != "" {
		return lyrics, nil
	}
	return "", errors.New("local lyric is empty")
}

func readLocalMusicCover(track *localMusicTrack) ([]byte, string, string, error) {
	if track == nil {
		return nil, "", "", errors.New("empty local music track")
	}
	if data, mimeType, ext, ok := embeddedLocalCover(track.absPath); ok {
		return data, mimeType, ext, nil
	}
	return readSidecarLocalCover(track.absPath)
}

func readSidecarLocalCover(audioPath string) ([]byte, string, string, error) {
	path, ext, found := localMusicSidecarFile(audioPath, localMusicCoverExts)
	if !found {
		return nil, "", "", errors.New("local cover not found")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, "", "", fmt.Errorf("read local cover: %w", err)
	}
	return data, localImageMimeByExt(ext), ext, nil
}

func embeddedLocalCover(audioPath string) ([]byte, string, string, bool) {
	picture, err := readLocalMusicPicture(audioPath)
	if err != nil || picture == nil || len(picture.Data) == 0 {
		return nil, "", "", false
	}
	mimeType := strings.TrimSpace(picture.MIMEType)
	if mimeType == "" {
		mimeType = http.DetectContentType(picture.Data)
	}
	if !strings.HasPrefix(mimeType, "image/") {
		mimeType = "image/jpeg"
	}
	return picture.Data, mimeType, imageExtByMime(mimeType), true
}

func localImageMimeByExt(ext string) string {
	known := map[string]string{
		".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
		".webp": "image/webp", ".bmp": "image/bmp", ".gif": "image/gif",
	}
	if value := known[strings.ToLower(ext)]; value != "" {
		return value
	}
	if detected := mime.TypeByExtension(ext); strings.HasPrefix(detected, "image/") {
		return detected
	}
	return "image/jpeg"
}

func imageExtByMime(mimeType string) string {
	extensions := map[string]string{
		"image/png": ".png", "image/webp": ".webp", "image/bmp": ".bmp",
		"image/x-ms-bmp": ".bmp", "image/gif": ".gif",
	}
	if ext := extensions[strings.ToLower(strings.TrimSpace(mimeType))]; ext != "" {
		return ext
	}
	return ".jpg"
}

func localMusicCoverFilename(track *localMusicTrack, ext string) string {
	if strings.TrimSpace(ext) == "" {
		ext = ".jpg"
	}
	return localAssetFilename(track, ext)
}

func localMusicLyricFilename(track *localMusicTrack) string {
	return localAssetFilename(track, ".lrc")
}

func localAssetFilename(track *localMusicTrack, ext string) string {
	name := firstNonEmpty(strings.TrimSpace(track.Name), strings.TrimSuffix(track.Filename, filepath.Ext(track.Filename)))
	artist := firstNonEmpty(strings.TrimSpace(track.Artist), "Unknown")
	return fileutil.SanitizeFilename(fmt.Sprintf("%s - %s%s", name, artist, ext))
}

func serveLocalMusicLyric(c *gin.Context, song *model.Track, download bool, saveLocal ...bool) {
	track, err := localTrackForLyric(song)
	if err != nil {
		writeMissingLocalLyric(c, download)
		return
	}
	allowed, err := localMusicReadAllowed(c, track)
	if err != nil {
		c.String(http.StatusInternalServerError, "ownership check failed")
		return
	}
	if !allowed {
		writeMissingLocalLyric(c, download)
		return
	}
	lyrics, err := readLocalMusicLyrics(track.absPath)
	if err != nil || strings.TrimSpace(lyrics) == "" {
		writeMissingLocalLyric(c, download)
		return
	}
	if !download && lyricTimestampPattern.MatchString(lyrics) {
		origins := resolveLocalChorusOrigins([]*localMusicTrack{track})
		origin := origins[normalizeRelPath(track.RelPath)]
		ref := model.Track{Source: origin.Source, ID: origin.SongID, Duration: track.Duration,
			Name: firstNonEmpty(origin.Name, track.Name), Artist: firstNonEmpty(origin.Artist, track.Artist)}
		lyrics = correctStoredLyrics(c.Request.Context(), &ref, lyrics)
	}
	formatted := formatLyricForMode(lyrics, c.DefaultQuery("format", "auto"))
	writeLocalLyricResponse(c, track, formatted, download, len(saveLocal) > 0 && saveLocal[0])
}

func writeLocalLyricResponse(c *gin.Context, track *localMusicTrack, lyrics string, download, saveLocal bool) {
	c.Header("X-Lyric-Format", classifyLyricFormat(lyrics))
	filename := localMusicLyricFilename(track)
	if download && saveLocal {
		saveWebAssetResponse(c, filename, []byte(lyrics))
		return
	}
	if download {
		setDownloadHeader(c, filename)
	}
	c.String(http.StatusOK, lyrics)
}

func localTrackForLyric(song *model.Track) (*localMusicTrack, error) {
	if song == nil {
		return nil, errors.New("empty song")
	}
	return localMusicTrackByID(song.ID)
}

func writeMissingLocalLyric(c *gin.Context, download bool) {
	if download {
		c.String(http.StatusNotFound, "Lyric not found")
		return
	}
	c.String(http.StatusOK, "[00:00.00] 纯音乐 / 无歌词")
}

type localMusicInspection struct {
	Valid    bool                     `json:"valid"`
	URL      string                   `json:"url"`
	Size     string                   `json:"size"`
	Bitrate  string                   `json:"bitrate"`
	Duration int                      `json:"duration"`
	Song     localMusicInspectionSong `json:"song"`
}

type localMusicInspectionSong struct {
	ID       string            `json:"id"`
	Source   string            `json:"source"`
	Name     string            `json:"name"`
	Artist   string            `json:"artist"`
	Album    string            `json:"album"`
	Cover    string            `json:"cover"`
	Duration int               `json:"duration"`
	Extra    map[string]string `json:"extra"`
}

func inspectLocalMusicFile(id, fallbackDuration string) (any, error) {
	track, err := localMusicTrackByID(id)
	if err != nil {
		return gin.H{"valid": false}, err
	}
	refreshLocalMusicInspection(track)
	return &localMusicInspection{
		Valid: true, Size: track.SizeText, Bitrate: localTrackBitrateText(track, fallbackDuration), Duration: track.Duration,
		Song: localMusicInspectionSong{
			ID: track.ID, Source: track.Source, Name: track.Name, Artist: track.Artist,
			Album: track.Album, Cover: track.Cover, Duration: track.Duration, Extra: track.Extra,
		},
	}, nil
}

func refreshLocalMusicInspection(track *localMusicTrack) {
	if probe, err := probeLocalMusicTrack(track); err == nil {
		applyLocalProbeResult(track, probe)
	}
	root, err := filepath.Abs(localMusicDownloadDir())
	if err != nil {
		return
	}
	cacheLocalMusicTrack(root, track)
}

func localTrackBitrateText(track *localMusicTrack, fallbackDuration string) string {
	if kbps, _ := strconv.Atoi(track.Extra["bitrate"]); kbps > 0 {
		return fmt.Sprintf("%d kbps", kbps)
	}
	seconds := track.Duration
	if seconds <= 0 {
		seconds, _ = strconv.Atoi(strings.TrimSpace(fallbackDuration))
	}
	if seconds > 0 && track.Size > 0 {
		return fmt.Sprintf("%d kbps", int((track.Size*8)/int64(seconds)/1000))
	}
	return "-"
}

func localMusicSavedCollectionNames(trackID string, userID uint) ([]string, error) {
	trackID = strings.TrimSpace(trackID)
	if db == nil || trackID == "" {
		return nil, nil
	}
	var collections []Collection
	query := db.Joins("JOIN saved_songs ON saved_songs.collection_id = collections.id").
		Where("saved_songs.song_id = ? AND saved_songs.source IN ?", trackID, []string{localMusicSource, legacyLocalMusicSource})
	if userID > 0 {
		query = query.Where("collections.user_id = ?", userID)
	}
	if err := query.Order("collections.id DESC").Find(&collections).Error; err != nil {
		return nil, err
	}
	names := make([]string, 0, len(collections))
	for _, collection := range collections {
		name := strings.TrimSpace(collection.Name)
		if name == "" {
			name = fmt.Sprintf("歌单 %d", collection.ID)
		}
		names = append(names, name)
	}
	return names, nil
}

func deleteLocalMusicTrackForUser(id string, userID uint, admin bool) error {
	track, err := localMusicTrackByID(id)
	if err != nil {
		return errors.New("本地音乐不存在或已不在下载目录内")
	}
	guardUser := userID
	if admin {
		guardUser = 0
	}
	collections, err := localMusicSavedCollectionNames(track.ID, guardUser)
	if err != nil {
		return err
	}
	if len(collections) > 0 {
		return fmt.Errorf("本地音乐已收藏在：%s。请先从这些自建歌单中取消收藏，再删除本地文件", strings.Join(collections, "、"))
	}
	rel := normalizeRelPath(track.RelPath)
	if admin {
		if err := os.Remove(track.absPath); err != nil {
			return err
		}
		if err := deleteDownloadRecordsByPath(rel); err != nil {
			return fmt.Errorf("文件已删除,清理下载归属失败: %w", err)
		}
		invalidateLocalMusicScanCache()
		return nil
	}

	if err := removeUserOwnedLocalFile(track, userID, rel); err != nil {
		return err
	}
	invalidateLocalMusicScanCache()
	return nil
}

func removeUserOwnedLocalFile(track *localMusicTrack, userID uint, rel string) error {
	shared, err := deleteDownloadRecordForUser(userID, rel)
	if err != nil || shared {
		return err
	}
	if err := os.Remove(track.absPath); err == nil {
		return nil
	} else {
		// 删文件失败 → 回滚刚删掉的归属记录,让"文件还在、记录也在"而不是
		// "文件还在、没人认领"。
		//
		// ★ 回滚本身也可能失败(2026-11 全库扫描修正):原写 `_ = recordDownload(...)`,
		//   一旦失败就是"文件还躺在盘上、但归属记录已丢" —— 该用户在本地库里
		//   再也看不到这个文件,管理员却能在磁盘上看到它;而且没有任何日志,
		//   事后完全查不出发生过什么。
		//   这里改成记日志:回滚失败属于"需要人工介入"的状态,必须留痕。
		if rollbackErr := recordDownload(userID, rel, localMusicSource, track.ID, track.Name, track.Artist); rollbackErr != nil {
			log.Printf(
				"[local-music] 删除文件失败后的归属回滚也失败, 该文件将成为无主记录 user=%d rel=%q removeErr=%v rollbackErr=%v",
				userID, rel, err, rollbackErr,
			)
		}
		return err
	}
}

func serveLocalMusicDownload(c *gin.Context, id string, saveLocal bool) {
	track, allowed, err := resolveLocalMusicRead(c, id)
	if err != nil {
		c.String(http.StatusInternalServerError, "ownership check failed")
		return
	}
	if !allowed {
		c.String(http.StatusNotFound, "Local music not found")
		return
	}
	if saveLocal {
		writeLocalMusicSavedResponse(c, track)
		return
	}
	media, err := os.Open(track.absPath)
	if err != nil {
		c.String(http.StatusNotFound, "Local music not found")
		return
	}
	defer media.Close()
	if info, statErr := media.Stat(); statErr == nil {
		// 200 全量:给原生播放器补 Content-Range(network stack 丢 CL 时靠它拿长度)。
		setFullContentRangeHint(c, info.Size())
	}
	c.Header("Content-Type", localAudioMimeByExt(track.Ext))
	setDownloadHeader(c, track.Filename)
	clearWriteDeadline(c)
	http.ServeContent(c.Writer, c.Request, track.Filename, track.modTime, media)
}

type localMusicSavedResponse struct {
	Status   string `json:"status"`
	Saved    bool   `json:"saved"`
	Path     string `json:"path"`
	Filename string `json:"filename"`
}

func writeLocalMusicSavedResponse(c *gin.Context, track *localMusicTrack) {
	response := localMusicSavedResponse{Status: "ok", Saved: true}
	response.Path, response.Filename = track.absPath, track.Filename
	c.JSON(http.StatusOK, response)
}

func resolveLocalMusicRead(c *gin.Context, id string) (*localMusicTrack, bool, error) {
	track, err := localMusicTrackByID(id)
	if err != nil {
		return nil, false, nil
	}
	allowed, err := localMusicReadAllowed(c, track)
	return track, allowed, err
}

func localMusicReadAllowed(c *gin.Context, track *localMusicTrack) (bool, error) {
	if track == nil {
		return false, nil
	}
	if currentUserIsAdmin(c) {
		return true, nil
	}
	owned, err := downloadedRelPathsForUser(currentUserID(c))
	if err != nil {
		return false, err
	}
	_, ok := owned[normalizeRelPath(track.RelPath)]
	return ok, nil
}

func localAudioMimeByExt(ext string) string {
	overrides := map[string]string{"aac": "audio/aac", "wav": "audio/wav"}
	if value := overrides[strings.ToLower(strings.TrimPrefix(ext, "."))]; value != "" {
		return value
	}
	return core.AudioMimeByExt(ext)
}
