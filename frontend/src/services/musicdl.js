import axios from 'axios';
import { normalizeSong, normalizeSongs, songWritePayload } from '../utils/songFields';
import { serverSaveSucceeded } from '../utils/serverDownloads';
import { urlSafeExtraValue } from '../utils/songUrlExtra';
import { decodePlaybackReason } from '../utils/playbackReason';

export { serverSaveSucceeded };

// 后端基址:开发期由 .env 的 VITE_MUSICDL_API 指定(见 .env.development.local 指向本地后端);
// 生产/同源部署(如 Docker 内后端托管前端)留空 → axios 走相对路径,自动用当前 origin。
// 禁止硬编码,遵循全局规则。
const API_BASE = import.meta.env.VITE_MUSICDL_API || '';
// 必须大于后端搜索预算(默认 60s)+ 网络/验活余量。
// 后端 searchSourceBudget 默认 60s,留出 30s 余量让后端结果稳定落地。
// 用户体验优先:60s 预算可保住 migu/kuwo 等主力源(约 34 首),避免 100s+ 的漫长等待。
const SEARCH_TIMEOUT_MS = 90000;
const LYRIC_TIMEOUT_MS = 150000;
// 补全的超时与搜索/歌词完全不是一个量级:用户在打字,等 1 秒就已经"过了那个词"。
// 后端对上游还有一层 2.5s 硬超时,这里 4s 留出网络余量;超时就当作没补全(静默丢弃)。
const SUGGEST_TIMEOUT_MS = 4000;

const client = axios.create({
  baseURL: API_BASE,
  timeout: 30000,
  // 敏感接口(登录/cookie)需携带管理员鉴权 cookie。
  // 注意:跨域携带 credentials 时后端 CORS 不能用通配 Origin(见后端 corsMiddleware 说明)。
  withCredentials: true,
});

const withSongs = (data, key = 'songs') => (
  data && Array.isArray(data[key]) ? { ...data, [key]: normalizeSongs(data[key]) } : data
);

export const SERVER_DOWNLOADS_CHANGED = 'melodex:server-downloads-changed';

const notifyServerDownloadsChanged = (detail) => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(SERVER_DOWNLOADS_CHANGED, { detail }));
};

// 全局 401 拦截:会话过期/失效时派发事件,由 AuthProvider 监听并切回登录页。
// 排除鉴权自身接口(/auth/*、/me),避免登录失败时误触发(它们自行处理 401)。
client.interceptors.response.use(
  (resp) => resp,
  (error) => {
    const status = error?.response?.status;
    const url = error?.config?.url || '';
    const isAuthEndpoint = url.includes('/api/v1/auth/') || url.endsWith('/api/v1/me');
    if (status === 401 && !isAuthEndpoint && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('melodex:unauthorized'));
    }
    return Promise.reject(error);
  }
);

// 多源搜索。type: song | lyric | playlist | album
export const searchMusic = async (keyword, { type = 'song', sources = [], exactArtist = '', skipWarm = false } = {}) => {
  const params = new URLSearchParams();
  params.set('q', keyword);
  params.set('type', type);
  if (exactArtist) params.set('exact_artist', exactArtist);
  if (skipWarm) params.set('skip_warm', '1');
  sources.forEach((s) => params.append('sources', s));

  const { data } = await client.get(`/api/v1/search?${params.toString()}`, {
    timeout: SEARCH_TIMEOUT_MS,
  });
  return withSongs(data); // { songs, playlists, type, keyword, sources, error }
};

// 搜索补全(联想)。后端会优先问平台权威接口(QQ smartbox / 网易 suggest),
// 失败时降级到"搜索历史 + 结果缓存" —— 所以这个接口本身几乎不会失败,
// 前端不必为它做错误态,只要"没结果就什么都不显示"。
//
// 超时给得比搜索短得多:补全是边打字边发的,慢了就是垃圾数据(用户已经输完了)。
export const getSearchSuggestions = async (keyword, { limit = 10, signal } = {}) => {
  const params = new URLSearchParams();
  params.set('q', keyword);
  if (limit) params.set('limit', String(limit));
  const { data } = await client.get(`/api/v1/search_suggestions?${params.toString()}`, {
    timeout: SUGGEST_TIMEOUT_MS,
    signal,
  });
  return {
    keywords: Array.isArray(data?.keywords) ? data.keywords : [],
    terms: Array.isArray(data?.terms) ? data.terms : [],
    songs: withSongs(data).songs,
    upstream: Boolean(data?.upstream),
  };
};

export const clearSearchCache = async (keyword, { types = ['song'], sources = [], exactArtist = '' } = {}) => {  const params = new URLSearchParams();
  params.set('q', keyword);
  (types.length ? types : ['song']).forEach((type) => params.append('type', type));
  if (exactArtist) params.set('exact_artist', exactArtist);
  sources.forEach((source) => params.append('sources', source));
  const { data } = await client.delete(`/api/v1/search_cache?${params.toString()}`);
  return data; // { deleted }
};

const recognitionExtForMime = (mime = '') => {
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('wav')) return 'wav';
  return 'webm';
};

// 听歌识曲:前端只上传短录音,第三方识曲 token/签名全部在后端处理。
export const recognizeAudio = async (blob) => {
  const form = new FormData();
  form.append('file', blob, `recognition.${recognitionExtForMime(blob?.type || '')}`);
  const { data } = await client.post('/api/v1/recognize', form, {
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    timeout: 60000,
  });
  return data; // { status, matched, provider, query, result, error? }
};

export const getRecognitionStatus = async () => {
  const { data } = await client.get('/api/v1/recognize/status');
  return data; // { enabled, provider, max_bytes, timeout, rate_limit_per_minute, error? }
};

// 每日推荐歌单(按源分栏)
export const getRecommend = async (sources = []) => {
  const params = new URLSearchParams();
  sources.forEach((s) => params.append('sources', s));
  const { data } = await client.get(`/api/v1/recommend?${params.toString()}`);
  return data; // { tabs: [{source, source_name, playlists:[], error}] }
};

// 可用音乐源清单(找歌页「来源」筛选的数据来源)。
// 后端 /api/v1/sources 返回 all / default / playlist / album 四组:
//   all      —— 全部可尝试的源(14 个,含 apple 这类下游已失效但仍可指定的);
//   default  —— 不传 sources 时后端实际扇出的源(9 个)。
// 前端只读清单,不在本地抄一份 —— 源增减时界面自动跟上。
export const getSources = async () => {
  const { data } = await client.get('/api/v1/sources');
  return {
    all: Array.isArray(data?.all) ? data.all : [],
    default: Array.isArray(data?.default) ? data.default : [],
    playlist: Array.isArray(data?.playlist) ? data.playlist : [],
    album: Array.isArray(data?.album) ? data.album : [],
  };
};

// 我在各平台创建/收藏的个人歌单(需先在设置里登录对应平台 cookie)。
// 传 options.uid 时改为查看**指定用户**的公开歌单(数字用户 ID);
// 不缓存(依登录态);未登录的源返回 tab.error。
export const getUserPlaylists = async (sources = [], options = {}) => {
  const params = new URLSearchParams();
  sources.forEach((s) => params.append('sources', s));
  const uid = String(options.uid || '').trim();
  if (uid) params.append('uid', uid);
  const qs = params.toString();
  const { data } = await client.get(`/api/v1/user_playlists${qs ? `?${qs}` : ''}`);
  return data; // { tabs: [{source, source_name, playlists:[{id,name,cover,track_count,creator,link}], error}] }
};

// 按昵称搜索平台用户,把昵称换成数字用户 ID(当前仅网易支持)。
export const searchPlatformUsers = async (source, keyword) => {
  const params = new URLSearchParams({ source, keyword });
  const { data } = await client.get(`/api/v1/user_search?${params.toString()}`);
  return Array.isArray(data?.users) ? data.users : [];
};

// 歌单分类(各源的分类标签)
export const getPlaylistCategories = async (sources = []) => {
  const params = new URLSearchParams();
  sources.forEach((s) => params.append('sources', s));
  const { data } = await client.get(`/api/v1/playlist_categories?${params.toString()}`);
  return data; // { sources: [{source, source_name, categories:[{id,name,group}], error}] }
};

// 某分类下的歌单(支持翻页,供首页无限滚动使用)。
// 返回 { playlists, source, error, page, page_size, has_more }
export const getCategoryPlaylists = async (source, categoryId, page = 1) => {
  const params = new URLSearchParams();
  params.set('source', source);
  if (categoryId) params.set('category_id', categoryId);
  if (page > 1) params.set('page', String(page));
  const { data } = await client.get(`/api/v1/category_playlists?${params.toString()}`);
  return data;
};

// 歌单详情(歌曲列表)
export const getPlaylistDetail = async (id, source) => {
  const { data } = await client.get(`/api/v1/playlist?id=${encodeURIComponent(id)}&source=${encodeURIComponent(source)}`);
  return withSongs(data); // { songs, type, source, link, error }
};

// 验音质:对真实下载源发探测请求,拿真实大小与码率(沿用 /music/inspect)
export const inspectQuality = async (song) => {
  const s = normalizeSong(song);
  const params = new URLSearchParams();
  params.set('id', s.id);
  params.set('source', s.source);
  if (s.duration) params.set('duration', s.duration);
  if (s.extra) params.set('extra', typeof s.extra === 'string' ? s.extra : JSON.stringify(s.extra));
  const { data } = await client.get(`/music/inspect?${params.toString()}`);
  return data; // { valid, url, size, bitrate }
};

// 播放/下载当前源失效时,让后端按歌名+歌手+时长寻找一个可播放的替代源。
export const switchSource = async (song, { target = '' } = {}) => {
  const s = normalizeSong(song);
  const params = new URLSearchParams();
  params.set('name', s.name || '');
  params.set('artist', s.artist || '');
  params.set('source', s.source || '');
  if (target) params.set('target', target);
  if (s.duration) params.set('duration', String(s.duration));
  const { data } = await client.get(`/music/switch_source?${params.toString()}`);
  return normalizeSong(data);
};

// 专辑详情(歌曲列表)
export const getAlbumDetail = async (id, source) => {
  const { data } = await client.get(`/api/v1/album?id=${encodeURIComponent(id)}&source=${encodeURIComponent(source)}`);
  return withSongs(data); // { songs, type, source, link, error }
};

// 歌词请求的去重与短时缓存。
//
// 背景(2026-11-22 真实日志):同一首歌的**不同候选**会各自触发一次 /music/lyric,
// 而该接口在后端要跑"6 个源并发兜底搜索 + 单源最多 6+6 秒",实测稳定耗 11~12 秒。
// 日志里「遗症」这一首连发了 3 次(kuwo → qq 各一次,全部无歌词),
// 等于 30 多秒全烧在注定失败的兜底上,用户看到的就是歌词面板一直转圈。
//
// 这里做两件事,都不改变任何既有对外行为:
//   1. **同 key 并发去重**:同一首歌同时只发一个请求,其余调用复用同一个 Promise。
//      这解决了"播放器 + 歌单/搜索行 + 播放页"同时要歌词时重复打后端的问题。
//   2. **短时缓存失败结果**:无歌词(空串)是最常见的慢路径,缓存它避免切来切去反复等。
//
// 注意 key 必须包含 source+id:同名不同源的歌是两个不同的实体,不能合并。
const LYRIC_DEDUPE_TTL_MS = 5 * 60 * 1000;
const lyricInFlight = new Map(); // key -> Promise<string>
const lyricSettled = new Map();  // key -> { text, at }

const lyricRequestKey = (song) => `${song.source || ''}::${song.id || ''}::${song.name || ''}`;

const rememberLyricResult = (key, text) => {
  const now = Date.now();
  lyricSettled.set(key, { text, at: now });
  // 顺手清掉过期项,避免长时间使用后 Map 无限增长。
  if (lyricSettled.size > 200) {
    for (const [k, entry] of lyricSettled) {
      if (now - entry.at > LYRIC_DEDUPE_TTL_MS) lyricSettled.delete(k);
    }
  }
};

// 歌词(纯文本 LRC,沿用 /music/lyric)
export const getLyric = async (song) => {
  const s = normalizeSong(song);
  const embeddedLyric = typeof s.extra?.lyric === 'string' ? s.extra.lyric.trim() : '';
  if (embeddedLyric && (!s.id || !embeddedLyric.includes('\n'))) return embeddedLyric;

  const key = embeddedLyric ? `${lyricRequestKey(s)}\n${embeddedLyric}` : lyricRequestKey(s);
  // 只有"查过且确实没歌词"才复用空结果;有歌词的不用这里的缓存,
  // 因为调用方(PlayerContext)自己已经有一套 lyricCache,重复缓存反而容易不一致。
  const settled = lyricSettled.get(key);
  if (settled && settled.text === '' && Date.now() - settled.at < LYRIC_DEDUPE_TTL_MS) {
    return '';
  }
  const pending = lyricInFlight.get(key);
  if (pending) return pending;

  const request = (async () => {
    const params = new URLSearchParams();
    params.set('id', s.id);
    params.set('source', s.source);
    params.set('name', s.name || '');
    params.set('artist', s.artist || '');
    if (s.album) params.set('album', s.album);
    if (s.duration) params.set('duration', String(s.duration));
    // 历史歌词只走 POST 请求体，避免把整首逐字歌词放进代理请求行。
    const lyricExtraValue = urlSafeExtraValue(s.extra);
    if (lyricExtraValue) params.set('extra', lyricExtraValue);
    const url = `/music/lyric?${params.toString()}`;
    if (embeddedLyric) {
      try {
        const { data } = await client.post(url, embeddedLyric, {
          headers: { 'Content-Type': 'text/plain' }, responseType: 'text', timeout: LYRIC_TIMEOUT_MS,
        });
        return typeof data === 'string' && data.trim() ? data : embeddedLyric;
      } catch (error) {
        console.warn('历史逐字歌词暂时无法核对，使用已保存歌词', error.message);
        return embeddedLyric;
      }
    }
    const { data } = await client.get(url, {
      responseType: 'text',
      timeout: LYRIC_TIMEOUT_MS,
    });
    return typeof data === 'string' ? data : '';
  })();

  lyricInFlight.set(key, request);
  try {
    const text = await request;
    if (!text) rememberLyricResult(key, '');
    return text;

  } finally {
    lyricInFlight.delete(key);
  }
};

// 构造 Melodex 下载/播放链接。
// stream=1 用于在线播放(<audio src>);否则触发下载(可选 embed 写入元数据)。
const buildDownloadParams = (song, extra = {}) => {
  const s = normalizeSong(song);
  const params = new URLSearchParams();
  params.set('id', s.id);
  params.set('source', s.source);
  params.set('name', s.name || '');
  params.set('artist', s.artist || '');
  if (s.album) params.set('album', s.album);
  if (s.duration) params.set('duration', String(s.duration));
  if (s.cover) params.set('cover', s.cover);
  // 逐字歌词只供前端直接展示,绝不进 URL:整首 LRC 可达几十 KB,会让
  // 播放/下载请求行超过反向代理上限、在 nginx 层被掐断(表现为 Failed to fetch)。
  const extraValue = urlSafeExtraValue(s.extra);
  if (extraValue) params.set('extra', extraValue);
  Object.entries(extra).forEach(([k, v]) => params.set(k, v));
  return params.toString();
};

// 在线播放 URL(流式)
export const getStreamUrl = (song) =>
  `${API_BASE}/music/download?${buildDownloadParams(song, { stream: '1' })}`;

// 播放前预检:问后端"这个源现在能不能给出播放地址",并在失败时把**具体原因**带回来。
//
// 为什么需要:普通 <audio> 流式播放拿不到 HTTP 响应头 —— 一旦 404,前端只知道"放不出",
// 不知道是"需要会员"还是"已下架"。用户侧表现就是点了没反应/自动跳下一首(2026-11-22
// 真实事故:酷我付费曲 fpay=1 连取址请求都不发,直接 404)。
// 这里只发 Range: bytes=0-1 的极小请求,代价可忽略,代价远小于"点了才知道放不出"。
//
// 返回 { ok:true } 或 { ok:false, reason, retryable }。
export const probePlaybackAvailability = async (song, { signal } = {}) => {
  const url = getStreamUrl(song);
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { Range: 'bytes=0-1' },
      signal,
    });
    if (response.ok || response.status === 206) {
      // 及时释放,别把连接挂在流上。
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      return { ok: true };
    }
    const headerReason = decodePlaybackReason(response.headers?.get?.('x-melodex-playback-reason') || '');
    const retryableHeader = response.headers?.get?.('x-melodex-playback-retryable');
    let retryable = true;
    if (retryableHeader === '0') retryable = false;
    else if (retryableHeader === '1') retryable = true;
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    return {
      ok: false,
      status: response.status || 0,
      reason: headerReason || '',
      retryable,
    };
  } catch (err) {
    // 网络层失败(断网/被中断)不当作"这首歌不可用",交给正常播放流程处理。
    if (err?.name === 'AbortError') return { ok: true, aborted: true };
    return { ok: false, status: 0, reason: '', retryable: true, networkError: true };
  }
};

// 锁屏连续播放分块：后端统一输出可独立重试、可追加到同一 MediaSource 的
// FLAC/fMP4 短块。与普通 stream URL 分开，避免不支持 MSE 的浏览器受到影响。
export const getPlaybackSegmentUrl = (song, chunkIndex = 0) =>
  `${API_BASE}/music/playback_segment?${buildDownloadParams(song, { chunk: String(chunkIndex) })}`;

// 直接下载 URL(浏览器下载;embed=1 写入 ID3 元数据与封面)
export const getDownloadUrl = (song) =>
  `${API_BASE}/music/download?${buildDownloadParams(song, { embed: '1' })}`;

// 下载到服务器(NAS):存到后端 data/downloads,带完整刮削(embed),本地音乐库可见。
// 后端 download 用 c.Query 读参数(走 URL),且要求 POST + 同源 + X-Requested-With(防 CSRF)。
export const saveToServer = async (song, { expectedUserId } = {}) => {
  const qs = buildDownloadParams(song, { embed: '1', save_local: '1' });
  const headers = { 'X-Requested-With': 'XMLHttpRequest' };
  if (Number(expectedUserId) > 0) {
    // 仅用于让后端确认“当前会话仍是批次启动用户”，后端不会据此选择归属。
    headers['X-Melodex-Expected-User-ID'] = String(expectedUserId);
  }
  const { data } = await client.post(`/music/download?${qs}`, null, {
    headers,
  });
  if (serverSaveSucceeded(data)) {
    notifyServerDownloadsChanged({
      action: 'saved',
      song: normalizeSong(song),
      userId: data.recorded_user_id,
    });
  }
  return data; // { status:'ok', saved:true, recorded:true, recorded_user_id, path, filename, warning? }
};

export const apiBase = API_BASE;

/**
 * 把 QQ 音乐封面 URL 的尺寸档提到 `size`（默认 800）。
 *
 * ★ 为什么需要（2026-11 实测，用户报「专辑模糊」）：
 *   后端返回的 cover 是 `.../T002R300x300M000...jpg` —— 只有 **300×300**。
 *   列表缩略图（40px）够用，但播放页把封面按**高度铺满整屏**
 *   （`background-size: auto 100%`，860px 高）→ 300px 被拉伸 **2.87 倍**，
 *   肉眼必然糊。而 QQ 源本身支持同一 ID 的更大档：
 *   实测 T002R300x300 / T002R500x500 / T002R800x800 都返回 200，
 *   800×800 是 181KB（300 是 38KB）。
 *
 * ★ 只改 QQ（gtimg）的 `R<数字>x<数字>` 段，其它源原样返回：
 *   网易/酷狗/咪咕的 URL 结构不同，乱改会 404。
 *   而且**只用于大尺寸展示场景**（播放页），列表缩略图仍走 300 档省流量。
 */
export const upgradeCoverUrl = (url, size = 800) => {
  if (!url || typeof url !== 'string') return url;
  // 只处理 QQ 音乐（gtimg）的固定模式 T002R300x300M000
  if (!/y\.gtimg\.cn|gtimg\.cn/.test(url)) return url;
  return url.replace(/R\d+x\d+M000/, `R${size}x${size}M000`);
};

// 封面代理 URL:封面源站常有防盗链 + 网易封面是 http(生产 https 会被浏览器拦混合内容),
// 故统一走后端 cover_proxy(带 referer + 磁盘缓存)。无 cover 返回空串(前端显占位)。
// 例外:本地音乐封面是站内相对路径(/music/local_music/cover?id=...),直接用原路径,
// 不能套 cover_proxy——cover_proxy 的 isPublicHTTPURL 会拒绝站内/相对 URL(SSRF 防护)返 403。
//
// `options.size` 传数字时把 QQ 封面升到该档（播放页用 800，列表默认不动）。
export const coverProxyUrl = (song, options = {}) => {
  const s = normalizeSong(song);
  let url = s.cover || '';
  if (!url) return '';
  // 站内相对路径(本地音乐封面)直接返回,拼上 API_BASE 即可。
  if (url.startsWith('/')) return `${API_BASE}${url}`;
  if (options.size) url = upgradeCoverUrl(url, options.size);
  const src = s.source || '';
  return `${API_BASE}/music/cover_proxy?url=${encodeURIComponent(url)}${src ? `&source=${encodeURIComponent(src)}` : ''}`;
};

// 标记鉴权错误,供 Settings 页给出清晰引导而非笼统“失败”。
export class AuthRequiredError extends Error {
  constructor(setupRequired) {
    super(setupRequired ? '需要先初始化管理员账号' : '需要先登录管理员账号');
    this.name = 'AuthRequiredError';
    this.setupRequired = !!setupRequired;
  }
}

// 把敏感接口的 401 统一转成 AuthRequiredError
const callSecure = async (fn) => {
  try {
    return await fn();
  } catch (e) {
    if (e?.response?.status === 401) {
      throw new AuthRequiredError(e.response.data?.setupRequired);
    }
    throw e;
  }
};

// ===== 多用户鉴权 / 账号管理 / 个人偏好 =====

// 当前登录用户 → { user:{id,username,role,disabled,created_at}, allowRegistration, setupRequired?, desktop? }
// 未登录返回 { authenticated:false, setupRequired?, allowRegistration }。
export const getMe = async () => {
  try {
    const { data } = await client.get('/api/v1/me');
    return { authenticated: true, ...data };
  } catch (e) {
    if (e?.response?.status === 401) {
      return {
        authenticated: false,
        setupRequired: !!e.response.data?.setupRequired,
        allowRegistration: !!e.response.data?.allowRegistration,
      };
    }
    throw e;
  }
};

// 初始化首个管理员 → { user }。setupToken 为服务启动终端打印的一次性令牌。
export const setupAdmin = async (username, password, setupToken) => {
  const { data } = await client.post('/api/v1/auth/setup', { username, password, setup_token: setupToken });
  return data;
};

// 登录 → { user }
export const login = async (username, password) => {
  const { data } = await client.post('/api/v1/auth/login', { username, password });
  return data;
};

// 自助注册(需后端开放)→ { user }
export const register = async (username, password) => {
  const { data } = await client.post('/api/v1/auth/register', { username, password });
  return data;
};

// 登出
export const logout = async () => {
  const { data } = await client.post('/api/v1/auth/logout');
  return data;
};

// ===== 搜索历史(按用户隔离,仅登录) =====

export const getSearchHistory = async () => {
  try {
    const { data } = await client.get('/music/search_history');
    return data.history || [];
  } catch {
    return []; // 未登录/出错时静默返回空,不打断搜索页
  }
};

// 删除单条(传 keyword)或清空(不传)
export const clearSearchHistory = async (keyword) => {
  const qs = keyword ? `?keyword=${encodeURIComponent(keyword)}` : '';
  await client.delete(`/music/search_history${qs}`, {
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });
};

// ===== 播放历史(最近播放,按用户隔离,仅登录,封顶 500 条) =====

// 记一次播放(播放器开始播放时 fire-and-forget 调用)。失败不打断播放。
export const recordPlayHistory = async (song) => {
  const payload = songWritePayload(song);
  if (!payload.id || !payload.source) return;
  try {
    await client.post('/music/play_history', payload, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
  } catch (err) {
    console.warn('记录播放历史失败', err);
  }
};

// 锁屏续播的低频诊断事件。仅记录音频状态与歌曲 ID，失败不影响播放。
export const reportPlaybackDiagnostic = async (payload) => {
  try {
    await client.post('/music/playback_diagnostics', payload, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      timeout: 5000,
    });
  } catch (err) {
    // 诊断通道不可反向干扰播放器，但保留控制台证据便于定位服务端拒绝原因。
    console.debug('播放诊断上报失败', err);
  }
};

// 取最近播放列表(按 played_at 降序)。
export const getPlayHistory = async () => {
  try {
    const { data } = await client.get('/music/play_history');
    return normalizeSongs(data.history || []);
  } catch {
    return [];
  }
};

// 删除单条(传 song:id+source)或清空(不传)。
export const clearPlayHistory = async (song) => {
  const qs = song && song.id && song.source
    ? `?id=${encodeURIComponent(song.id)}&source=${encodeURIComponent(song.source)}`
    : '';
  await client.delete(`/music/play_history${qs}`, {
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });
};

// ===== 收藏(「我喜欢」歌单,按用户隔离) =====

const favoriteStatusBatch = {
  timer: null,
  queue: new Map(),
};

const favoritePairKey = (song) => `${song.source}\u001f${song.id}`;

const flushFavoriteStatusBatch = async () => {
  const entries = Array.from(favoriteStatusBatch.queue.values());
  favoriteStatusBatch.queue.clear();
  favoriteStatusBatch.timer = null;
  if (!entries.length) return;

  const runChunk = async (chunk) => {
    const { data } = await client.post('/music/favorites/status_batch', {
      songs: chunk.map((entry) => songWritePayload(entry.song)),
    }, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    const statusByKey = new Map();
    (data.statuses || []).forEach((item) => {
      statusByKey.set(`${item.source}\u001f${item.id}`, !!item.favorited);
    });
    chunk.forEach((entry) => {
      const favorited = statusByKey.get(favoritePairKey(entry.song)) || false;
      entry.resolve(favorited);
    });
  };

  try {
    for (let i = 0; i < entries.length; i += 500) {
      await runChunk(entries.slice(i, i + 500));
    }
  } catch (err) {
    entries.forEach((entry) => entry.reject(err));
  }
};

// 查某歌是否已收藏 → bool
export const getFavoriteStatus = async (song) => {
  const s = normalizeSong(song);
  if (!s.id || !s.source) return false;
  return new Promise((resolve, reject) => {
    const key = favoritePairKey(s);
    const existing = favoriteStatusBatch.queue.get(key);
    if (existing) {
      existing.resolve = ((prevResolve) => (value) => {
        prevResolve(value);
        resolve(value);
      })(existing.resolve);
      existing.reject = ((prevReject) => (err) => {
        prevReject(err);
        reject(err);
      })(existing.reject);
    } else {
      favoriteStatusBatch.queue.set(key, { song: s, resolve, reject });
    }
    if (!favoriteStatusBatch.timer) {
      favoriteStatusBatch.timer = globalThis.setTimeout(flushFavoriteStatusBatch, 25);
    }
  }).catch(() => false);
};

// 切换收藏(有则取消/无则加)→ 返回切换后的 bool
export const toggleFavorite = async (song) => {
  const { data } = await client.post('/music/favorites/toggle', songWritePayload(song), { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
  return !!data.favorited;
};

// ===== 用户管理(仅管理员) =====

export const adminListUsers = async () =>
  callSecure(async () => {
    const { data } = await client.get('/api/v1/admin/users');
    return data; // { users:[], allowRegistration }
  });

export const adminCreateUser = async (username, password, role) =>
  callSecure(async () => {
    const { data } = await client.post('/api/v1/admin/users', { username, password, role });
    return data;
  });

export const adminSetUserRole = async (id, role) =>
  callSecure(async () => {
    const { data } = await client.put(`/api/v1/admin/users/${id}/role`, { role });
    return data;
  });

export const adminSetUserDisabled = async (id, disabled) =>
  callSecure(async () => {
    const { data } = await client.put(`/api/v1/admin/users/${id}/disabled`, { disabled });
    return data;
  });

export const adminResetPassword = async (id, password) =>
  callSecure(async () => {
    const { data } = await client.put(`/api/v1/admin/users/${id}/password`, { password });
    return data;
  });

export const adminDeleteUser = async (id) =>
  callSecure(async () => {
    const { data } = await client.delete(`/api/v1/admin/users/${id}`);
    return data;
  });

export const adminSetRegistration = async (allow) =>
  callSecure(async () => {
    const { data } = await client.put('/api/v1/admin/registration', { allow });
    return data;
  });

// ===== 二维码登录 / Cookie 管理 / 本地音乐 =====

export const getQRSources = async () => {
  const { data } = await client.get('/api/v1/qr_login/sources');
  const qrSources = data.sources || [];
  const cookieSources = data.cookie_sources || qrSources;
  const seen = new Set();
  return [...cookieSources, ...qrSources]
    .filter((source) => {
      if (seen.has(source)) return false;
      seen.add(source);
      return true;
    })
    .map((source) => ({ source, qr: qrSources.includes(source) }));
};

// 创建二维码登录会话 → { source, key, url, image_url }
export const createQRLogin = async (source) =>
  callSecure(async () => {
    const { data } = await client.post(`/api/v1/qr_login/${encodeURIComponent(source)}`);
    return data;
  });

// 轮询登录状态 → { status, cookie, ... }  status: waiting/scanned/success/expired/failed
export const checkQRLogin = async (source, key) =>
  callSecure(async () => {
    const { data } = await client.get(`/api/v1/qr_login/${encodeURIComponent(source)}?key=${encodeURIComponent(key)}`);
    return data;
  });

// 各源登录状态 → { loggedIn, details }; details 不含 Cookie 明文
export const getCookieStatus = async () =>
  callSecure(async () => {
    const { data } = await client.get('/api/v1/cookies?verify=1');
    return {
      loggedIn: data.logged_in || {},
      details: data.details || {},
    };
  });

// 退出某源登录
export const clearCookie = async (source) =>
  callSecure(async () => {
    const { data } = await client.delete(`/api/v1/cookies/${encodeURIComponent(source)}`);
    return data;
  });

// 手动填入某源 cookie(扫码拿不到完整鉴权字段时,如 QQ 音乐的 qm_keyst)
export const setCookie = async (source, cookie) =>
  callSecure(async () => {
    const { data } = await client.post(`/api/v1/cookies/${encodeURIComponent(source)}`, { cookie });
    return data;
  });

// 本地音乐列表(沿用 /music/local_music)
export const getLocalMusic = async ({ offset = 0, limit = 100, refresh = false } = {}) => {
  const params = new URLSearchParams();
  params.set('offset', offset);
  params.set('limit', limit);
  if (refresh) params.set('refresh', '1');
  const { data } = await client.get(`/music/local_music?${params.toString()}`);
  return withSongs(data, 'tracks'); // { download_dir, exists, tracks, total, has_more, ... }
};

// 当前用户可见、且服务器磁盘上仍存在的下载记录。
// 用于刷新/重新进入网页后恢复 SongRow 的“服务器”状态。
export const getServerDownloads = async () => {
  const { data } = await client.get('/music/downloads');
  return data; // { downloads:[{source,song_id,name,artist,rel_path,downloaded_at}], total }
};

// 删除本地音乐
export const deleteLocalMusic = async (id) => {
  const { data } = await client.delete(`/music/local_music?id=${encodeURIComponent(id)}`);
  notifyServerDownloadsChanged({ action: 'refresh' });
  return data;
};

// 上传本地音乐文件(multipart),返回 { status, track }
export const uploadLocalMusic = async (file) => {
  const form = new FormData();
  form.append('file', file);
  const { data } = await client.post('/music/local_music/upload', form, {
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });
  notifyServerDownloadsChanged({ action: 'refresh' });
  return data;
};
