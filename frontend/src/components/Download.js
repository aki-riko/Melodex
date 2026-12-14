import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useQuery, useQueryClient } from 'react-query';
import {
  searchMusic,
  getSources,
  getRecommend,
  getPlaylistDetail,
  getAlbumDetail,
  getSearchHistory,
  clearSearchHistory,
  clearSearchCache,
  coverProxyUrl,
  recognizeAudio,
  getRecognitionStatus,
} from '../services/musicdl';
import {
  Compass,
  Mic,
  Music,
  Play,
  Search,
  Square,
  X,
} from 'lucide-react';
import SongRow, { SongListHeader } from './SongRow';
import SearchAlbumRow from './SearchAlbumRow';
import SearchPlaylistRow from './SearchPlaylistRow';
import { usePlayer } from '../contexts/PlayerContext';
import { useAuth } from '../contexts/AuthContext';
import { useFeedback } from '../contexts/FeedbackContext';
import { useBackLayer } from '../contexts/backNavigation.js';
import {
  SearchSuggestionList,
  pickSuggestionName,
  resolveSuggestionKey,
  suggestionMenuCount,
  toSuggestTerms,
  useSearchSuggestions,
} from './SearchSuggestions.js';
import { useCachedRefresh } from '../hooks/useCachedRefresh';
import { createPendingSourcesPoller } from '../hooks/pendingSourcesPoll';
import { useBulkActions } from '../hooks/useBulkActions';
import { songIdentityKey } from '../utils/songIdentity';
import { mergeCollections } from '../utils/searchCollections.mjs';
import { availableResultTabs, resolveResultTab } from '../utils/resultTabs.mjs';
import { sourceLabel } from '../utils/sourceLabels';
import {
  readSearchSources,
  searchSourcesKey,
  writeSearchSources,
} from '../utils/searchSources';
import Button from '../ui/Button';
import { PageHeader, SectionHeader } from '../ui/Card';
import { SEARCH_FIELD_ICON_CLASS, SEARCH_FIELD_INPUT_CLASS } from '../ui/searchField';
import Segmented from '../ui/Segmented';
import Combobox from '../ui/Combobox';
import StatusLine from '../ui/StatusLine';
import ScrollRow from '../ui/ScrollRow';
import EmptyState from '../ui/EmptyState';
import DetailHeader from '../ui/DetailHeader';
import { MEDIA_CARD_ROW_WIDTH, mediaCardClass } from '../ui/mediaCard';
import { LyricDialog, useSongLyric } from './useSongLyric';
import LoadingState from './LoadingState';
import { cn } from '../ui/cn';

// ===== 搜索/推荐双视图 =====
// 字段名必须是 `value`:ui/Segmented 用 `opt.value` 判选中态、也在 onChange 里回传它。
// 之前这里写成了 `key`,后果是静默的灾难 ——
//   · opt.value 恒为 undefined → 两个选项永远不显示选中态(界面看着一坨灰、分不清当前在哪)
//   · 点击时 onChange(undefined) → setTab(undefined) → 搜索/推荐两块都不渲染 = 内容区空白
// 没有类型检查、没有运行时校验,构建和门禁都不会报错,只能靠肉眼发现。
const TABS = [
  { value: 'search', label: '搜索下载', icon: Search },
  { value: 'discover', label: '推荐歌单', icon: Compass },
];

// 搜索结果三分类。此前单曲/专辑/歌单三块**平铺**在同一页:歌单 82 张、专辑 8 张
// 先占掉两屏,真正的单曲列表被推到最下面,用户要滚很久才看到自己搜的歌。
// 现在改成顶部分段控件切换(同 Fluent 的 Segmented),一次只显示一类。
// 字段名必须是 `value`(见 ui/Segmented.js 的说明)。
const RESULT_TABS = [
  { value: 'songs', label: '单曲' },
  { value: 'albums', label: '专辑' },
  { value: 'playlists', label: '歌单' },
];

const COMBINED_SEARCH_RESULT_LIMIT = 80;
const SEARCH_LINK_RE = /^(https?:\/\/|www\.)/i;
const RECOGNITION_RECORD_MS = 10000;
const RECOGNITION_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4',
];

// nonce 参与 key:同一个词再搜一次时强制成为一次新查询（见 submitSearch 的注释）。
// 注意 `staleTime` 仍然保留 —— 它保护的是「切页回来别重搜」，
// 而不是「用户手动再搜一次也别搜」，两者的区别正是这个 nonce。
//
// sourcesKey 也参与 key:来源筛选变了就是**另一组结果**,不能沿用上一组缓存,
// 否则界面上显示的仍是旧来源的列表(后端按 sources 分别缓存,前端 key 必须对齐)。
// 键里用排序后的稳定串(见 utils/searchSources.js),勾选顺序不同不产生新查询。
const searchQueryKey = (keyword, nonce = 0, sourcesKey = '') => (
  ['musicdl-search', 'combined', keyword, nonce, sourcesKey]
);

const compactSearchText = (value) => String(value || '').replace(/[\s/\\|,，.。;；:：!！?？、'"“”‘’《》<>()[\]【】{}-]+/g, '').toLocaleLowerCase();

const hasExactLyricHit = (song, query) => {
  const q = compactSearchText(query);
  if (q.length < 5) return false;
  const match = song?.extra && typeof song.extra === 'object' ? song.extra.lyric_match : '';
  return compactSearchText(match).includes(q);
};

const textOr = (primary, fallback) => {
  const text = String(primary ?? '').trim();
  return text || String(fallback ?? '').trim();
};

const numberOr = (primary, fallback) => {
  const value = Number(primary || 0);
  return value > 0 ? value : (Number(fallback || 0) || 0);
};

const mergeSongData = (base, incoming) => ({
  ...incoming,
  ...base,
  name: textOr(base?.name, incoming?.name),
  artist: textOr(base?.artist, incoming?.artist),
  album: textOr(base?.album, incoming?.album),
  album_id: textOr(base?.album_id, incoming?.album_id),
  cover: textOr(base?.cover, incoming?.cover),
  link: textOr(base?.link, incoming?.link),
  ext: textOr(base?.ext, incoming?.ext),
  duration: numberOr(base?.duration, incoming?.duration),
  size: numberOr(base?.size, incoming?.size),
  bitrate: numberOr(base?.bitrate, incoming?.bitrate),
  is_vip: Boolean(base?.is_vip || incoming?.is_vip),
  extra: {
    ...(incoming?.extra || {}),
    ...(base?.extra || {}),
    lyric_match: (base?.extra?.lyric_match || incoming?.extra?.lyric_match || ''),
  },
});

const artistParts = (artist) => String(artist || '')
  .split(/[、,，/&\s-]+/)
  .map(compactSearchText)
  .filter((part) => part.length >= 2);

const combinedSearchKey = (song) => {
  const source = String(song?.source || '').trim();
  const id = String(song?.id || '').trim();
  if (source && id) return `${source}:${id}`;
  const title = compactSearchText(song?.name);
  const artist = compactSearchText(song?.artist);
  const duration = song?.duration || '';
  return title ? `${source}:${title}:${artist}:${duration}` : songIdentityKey(song);
};

const pickRecognitionMimeType = () => {
  if (typeof window === 'undefined' || typeof window.MediaRecorder === 'undefined') return '';
  return RECOGNITION_MIME_TYPES.find((type) => window.MediaRecorder.isTypeSupported(type)) || '';
};

// 是否该弹补全下拉。
// 粘贴链接时不弹:后端对 `http` 开头的输入直接返回空(见
// jsonSearchSuggestionsHandler 的 `strings.HasPrefix(strings.ToLower(query), "http")`),
// 前端还硬弹一个只有「搜索「<长链接>」」的下拉纯属噪音。
// 这里比 SEARCH_LINK_RE 更宽一点(多加 www. 与裸 http 前缀),是为了与后端口径对齐 ——
// 判断标准是"后端会不会给联想",不是"这算不算合法链接"。
const SUGGEST_LINK_RE = /^(?:https?:|www\.)/i;
const shouldShowSearchSuggest = (value) => {
  const text = String(value || '').trim();
  return Boolean(text) && !SUGGEST_LINK_RE.test(text);
};

const recognitionErrorMessage = (err) => (
  err?.response?.data?.error || err?.message || '听歌识曲失败，请稍后再试'
);

const formatRecognitionBytes = (bytes) => {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1024 * 1024) return `${Math.round(value / 1024 / 1024)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
};

const hasTitleArtistHit = (song, query) => {
  const q = compactSearchText(query);
  const title = compactSearchText(song?.name);
  if (!q || title.length < 2 || !q.includes(title)) return false;
  const artists = artistParts(song?.artist);
  return artists.length === 0 || artists.some((artist) => q.includes(artist));
};

const mergeSearchSongs = (query, songSongs = [], lyricSongs = []) => {
  const lyricFirst = lyricSongs.some((song) => hasExactLyricHit(song, query));
  const orderedGroups = lyricFirst ? [lyricSongs, songSongs] : [songSongs, lyricSongs];
  const byKey = new Map();
  const merged = [];

  const appendSong = (song) => {
    const key = combinedSearchKey(song);
    if (!key) return;
    const existing = byKey.get(key);
    if (existing) {
      byKey.set(key, mergeSongData(existing, song));
      return;
    }
    byKey.set(key, song);
    merged.push(key);
  };

  const appendGroup = (group, predicate = null) => {
    group.forEach((song) => {
      if (!predicate || predicate(song)) appendSong(song);
    });
  };

  if (!lyricFirst) {
    orderedGroups.forEach((group) => appendGroup(group, (song) => hasTitleArtistHit(song, query)));
  }
  orderedGroups.forEach((group) => appendGroup(group));

  return merged.map((key) => byKey.get(key));
};

const searchSongsLyricsAndAlbums = async (keyword, sources = []) => {
  const query = keyword.trim();
  const isLink = SEARCH_LINK_RE.test(query);
  const requests = [
    ['song', searchMusic(query, { type: 'song', sources, skipWarm: true })],
    // 歌单搜索(后端 type=playlist,五个源)。**链接也照发**:
    //   歌单链接走 type=song 只会被展开成曲目列表,歌单对象要靠这一路带回来;
    //   歌曲链接这一路会失败,但 Promise.allSettled 会兜住,不影响歌曲结果。
    ['playlist', searchMusic(query, { type: 'playlist', sources, skipWarm: true })],
    ...(isLink ? [] : [
      ['lyric', searchMusic(query, { type: 'lyric', sources, skipWarm: true })],
      ['album', searchMusic(query, { type: 'album', sources, skipWarm: true })],
    ]),
  ];
  const results = await Promise.allSettled(requests.map(([, request]) => request));
  const resultByType = Object.fromEntries(requests.map(([type], index) => [type, results[index]]));
  const dataFor = (type) => (
    resultByType[type]?.status === 'fulfilled' ? resultByType[type].value : null
  );
  const songData = dataFor('song');
  const lyricData = dataFor('lyric');
  const albumData = dataFor('album');
  const playlistData = dataFor('playlist');
  const failures = results
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason?.message || String(result.reason));

  if (!songData && !lyricData && !albumData && !playlistData) {
    throw new Error(failures[0] || '搜索失败');
  }

  const songs = mergeSearchSongs(query, songData?.songs || [], lyricData?.songs || []).slice(0, COMBINED_SEARCH_RESULT_LIMIT);
  const albums = albumData?.playlists || [];
  // 歌单两路合并:关键词搜索 + 链接解析顺带回来的那张(type=song 的 playlists 通常为空)。
  const playlists = mergeCollections(playlistData?.playlists, songData?.playlists);
  const hasResults = songs.length > 0 || albums.length > 0 || playlists.length > 0;

  // 歌曲链路的失败必须单独记账,不能被专辑的成功掩盖。
  // 专辑只查 5 个较快的源、歌曲要查 7 个;两条链路快慢差一个量级,
  // 歌曲超时而专辑成功是常见组合 —— 此前错误被 hasResults 清空,界面照旧报成功。
  const songRequestsFailed = !songData && !lyricData;
  const songsError = songData?.error
    || lyricData?.error
    || (songRequestsFailed ? (failures[0] || '歌曲搜索失败') : '');

  return {
    ...(songData || lyricData || albumData || playlistData || {}),
    type: 'combined',
    keyword: query,
    songs,
    albums,
    playlists,
    cached: !!(songData?.cached || lyricData?.cached || albumData?.cached || playlistData?.cached),
    refreshing: !!(songData?.refreshing || lyricData?.refreshing || albumData?.refreshing || playlistData?.refreshing),
    cached_at: songData?.cached_at || lyricData?.cached_at || albumData?.cached_at || playlistData?.cached_at,
    pending_sources: [...new Set([
      ...(songData?.pending_sources || []),
      ...(lyricData?.pending_sources || []),
      ...(albumData?.pending_sources || []),
      ...(playlistData?.pending_sources || []),
    ])],
    error: hasResults ? '' : (songData?.error || lyricData?.error || albumData?.error || playlistData?.error || failures[0] || ''),
    songsError: songs.length === 0 ? songsError : '',
  };
};

const SORT_OPTIONS = [
  { value: 'recommended', label: '推荐', hint: '优先匹配原唱与来源顺序' },
  { value: 'quality', label: '高音质', hint: '按搜索返回音质预估' },
  { value: 'compact', label: '小文件', hint: '适合省空间和流量' },
];

const SORT_PRESETS = {
  recommended: { field: 'relevance', order: 'desc' },
  quality: { field: 'quality', order: 'desc' },
  compact: { field: 'size', order: 'asc' },
};

// ===== 最近搜索 =====
const RecentSearches = ({ items, onPick, onDelete, onClearAll }) => {
  if (!items.length) return null;
  return (
    <section className="mb-5">
      <SectionHeader
        title="最近搜索"
        actions={(
          <Button variant="link" size="sm" onClick={onClearAll}>清空</Button>
        )}
      />
      <div className="flex flex-wrap gap-1.5">
        {items.map((h) => (
          <span key={h.keyword} className="group inline-flex items-center overflow-hidden rounded-control border border-border surface-control">
            <button
              type="button"
              onClick={() => onPick(h.keyword)}
              title={`搜索「${h.keyword}」`}
              className="min-h-touch pl-3 pr-1 type-caption text-foreground transition-colors duration-base hover:text-primary"
            >
              {h.keyword}
            </button>
            <button
              type="button"
              onClick={(e) => onDelete(h.keyword, e)}
              aria-label={`删除搜索记录「${h.keyword}」`}
              className="flex flex-shrink-0 min-h-touch w-8 items-center justify-center text-muted-foreground transition-colors duration-base hover:text-destructive-text"
            >
              <X size={14} />
            </button>
          </span>
        ))}
      </div>
    </section>
  );
};

// ===== 推荐歌单 =====
const PlaylistCard = ({ playlist, onOpen }) => {
  const [failed, setFailed] = useState(false);
  const cover = failed ? '' : coverProxyUrl(playlist);
  return (
    <button
      type="button"
      onClick={() => onOpen({ id: playlist.id, source: playlist.source, name: playlist.name })}
      className={mediaCardClass(MEDIA_CARD_ROW_WIDTH)}
      title={`打开歌单「${playlist.name}」`}
    >
      <div className="aspect-square overflow-hidden rounded-md bg-secondary">
        {cover ? (
          <img
            src={cover}
            alt=""
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-slow ease-standard group-hover:scale-[1.03]"
            onError={() => setFailed(true)}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-muted-foreground">
            <Music size={28} />
          </div>
        )}
      </div>
      {/* ★ 标题固定占 2 行高度（2026-11，同 HomeRecommendations 的 PlaylistCard）：
          单行标题的卡片会比两行的矮一截，整排参差不齐。`min-h-[2lh]` 补齐。 */}
      <p className="mt-1.5 line-clamp-2 min-h-[2lh] type-caption font-semibold leading-snug text-foreground">
        {playlist.name}
      </p>
    </button>
  );
};

const DiscoverPane = ({ state, onOpen, onRetry }) => {
  if (state.isLoading && !state.data) {
    return <LoadingState title="加载推荐歌单" detail="正在从网易云和 QQ 拉取推荐内容" rows={3} />;
  }
  if (state.isError) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4">
        <StatusLine tone="error" layout="banner">
          加载推荐歌单失败:{String(state.error?.message || state.error)}
        </StatusLine>
        <Button variant="secondary" size="sm" className="mt-3" onClick={onRetry} loading={state.isFetching}>
          重试
        </Button>
      </div>
    );
  }

  const tabs = state.data?.tabs || [];
  const visibleTabs = tabs.filter((tab) => (tab.playlists || []).length > 0 || tab.error);

  if (!visibleTabs.length) {
    return (
      <EmptyState
        icon={Compass}
        title="暂时没有推荐歌单"
        description="上游源可能繁忙或需要登录。稍后重试，或先去「搜索下载」找歌。"
        action={<Button variant="secondary" onClick={onRetry} loading={state.isFetching}>重新加载</Button>}
      />
    );
  }

  return (
    <div className="space-y-6">
      {state.data?.cached && state.data?.refreshing && (
        <StatusLine tone="neutral" loading>
          正在后台更新缓存,先显示上次结果
        </StatusLine>
      )}
      {visibleTabs.map((tab) => (
        <section key={tab.source} aria-labelledby={`discover-${tab.source}`}>
          <SectionHeader
            id={`discover-${tab.source}`}
            title={tab.source_name || tab.source}
            count={(tab.playlists || []).length ? `${(tab.playlists || []).length} 张` : undefined}
          />
          {tab.error ? (
            <StatusLine tone="warning">{tab.error}</StatusLine>
          ) : (
            <ScrollRow label={`${tab.source_name || tab.source} 推荐歌单`}>
              {(tab.playlists || []).map((pl) => (
                <PlaylistCard key={`${pl.source}-${pl.id}`} playlist={pl} onOpen={onOpen} />
              ))}
            </ScrollRow>
          )}
        </section>
      ))}
    </div>
  );
};

// ===== 远端歌单/专辑详情 =====
const RemoteCollectionDetail = ({
  meta, kind = 'playlist', state, onBack, onPlay, onTogglePlayback, onShowLyric, isPlaying, isPaused,
  backLabel, contextLabel,
}) => {
  const songs = state.data?.songs || [];
  const { user, offline } = useAuth();
  const userId = user?.id || 0;
  const isAlbum = kind === 'album';
  const contentLabel = contextLabel || (isAlbum ? '专辑' : '推荐歌单');
  const taskKey = `user:${userId}:${kind}:${meta.source}:${meta.id}`;
  const {
    bulkDownload, bulkCache, handleDownloadAll, handleCacheAll, handleCopyToMine, hasAnyState,
  } = useBulkActions({ taskKey, songs, scopePrefix: `remote-${kind}` });
  const [coverFailed, setCoverFailed] = useState(false);
  useEffect(() => setCoverFailed(false), [meta.cover, meta.id, meta.source]);
  const cover = coverFailed ? '' : coverProxyUrl(meta);

  const downloadLabel = bulkDownload.phase === 'done' ? '已下载'
    : bulkDownload.phase === 'fail' ? '重试下载'
      : bulkDownload.phase === 'running' ? `下载中 ${bulkDownload.done || 0}/${bulkDownload.total || songs.length}`
        : '下载到服务器';
  const cacheLabel = bulkCache.phase === 'done' ? '已缓存'
    : bulkCache.phase === 'fail' ? '重试缓存'
      : bulkCache.phase === 'running' ? `缓存中 ${bulkCache.done || 0}/${bulkCache.total || songs.length}`
        : '缓存到本机';

  return (
    <div>
      <Button variant="ghost" size="sm" onClick={onBack} className="mb-4 -ml-2">
        ← {backLabel || (isAlbum ? '返回搜索结果' : '返回推荐歌单')}
      </Button>

      <DetailHeader
        cover={(
          <div className="flex h-28 w-28 items-center justify-center overflow-hidden rounded-lg bg-secondary shadow-subtle sm:h-32 sm:w-32">
            {cover ? (
              <img src={cover} alt="" className="h-full w-full object-cover" onError={() => setCoverFailed(true)} />
            ) : (
              <Music size={36} className="text-muted-foreground" />
            )}
          </div>
        )}
        eyebrow={contentLabel}
        title={meta.name}
        meta={(
          <>
            {meta.creator ? `${meta.creator} · ` : ''}
            <span className="nums">{songs.length}</span> 首
          </>
        )}
        actions={(
          <>
            <Button
              variant="primary"
              onClick={() => songs.length && onPlay(songs[0], songs)}
              disabled={!songs.length}
            >
              <Play size={16} fill="currentColor" aria-hidden="true" />
              播放全部
            </Button>
            <Button
              variant="secondary"
              onClick={handleDownloadAll}
              loading={bulkDownload.phase === 'running'}
              disabled={!songs.length || offline || bulkDownload.phase === 'running'}
              title={offline ? '离线状态无法下载到服务器' : `把这张${contentLabel}存到服务器曲库`}
            >
              {downloadLabel}
            </Button>
            <Button
              variant="secondary"
              onClick={handleCacheAll}
              loading={bulkCache.phase === 'running'}
              disabled={!songs.length || offline || bulkCache.phase === 'running'}
              title={offline ? '离线状态无法缓存新歌曲' : '存到当前浏览器/PWA，可离线听'}
            >
              {cacheLabel}
            </Button>
            <Button
              variant="ghost"
              onClick={() => handleCopyToMine(meta.name || contentLabel)}
              disabled={!songs.length || offline}
              title="复制成我自己的歌单"
            >
              加入我的歌单
            </Button>
          </>
        )}
      />

      {hasAnyState && (
        <div className="mb-4 space-y-1.5 rounded-md border border-border bg-card/50 px-3 py-2">
          {(bulkDownload.phase !== 'idle' || bulkCache.phase !== 'idle') && (
            <StatusLine
              tone={bulkDownload.phase === 'fail' || bulkCache.phase === 'fail' ? 'error' : 'neutral'}
              loading={bulkDownload.phase === 'running' || bulkCache.phase === 'running'}
            >
              服务器下载 {bulkDownload.phase === 'idle' ? '—' : `${bulkDownload.done || 0}/${bulkDownload.total || 0}${bulkDownload.fail ? ` · 失败 ${bulkDownload.fail}` : ''}`}
              <span className="mx-2 text-border">|</span>
              本机缓存 {bulkCache.phase === 'idle' ? '—' : `${bulkCache.done || 0}/${bulkCache.total || 0}${bulkCache.fail ? ` · 失败 ${bulkCache.fail}` : ''}`}
            </StatusLine>
          )}
        </div>
      )}

      {state.isLoading && songs.length === 0 && (
        <LoadingState title={`加载${contentLabel}`} detail="正在读取曲目与封面" rows={5} />
      )}
      {state.isError && (
        <StatusLine tone="error" layout="banner" className="mb-3">
          加载{contentLabel}失败:{String(state.error?.message || state.error)}
        </StatusLine>
      )}
      {state.data?.error && (
        <StatusLine tone="error" layout="banner" className="mb-3">{state.data.error}</StatusLine>
      )}
      {!state.isLoading && state.data && songs.length === 0 && (
        <EmptyState compact icon={Music} title={`这张${contentLabel}没有可显示的曲目`} />
      )}

      {songs.length > 0 && (
        <>
          <SongListHeader />
          <div className="space-y-0.5">
            {songs.map((song, idx) => (
              <SongRow
                key={songIdentityKey(song) || `${song.source}-${song.id}`}
                song={song}
                index={idx}
                isPlaying={isPlaying(song)}
                isPaused={isPaused}
                onTogglePlayback={onTogglePlayback}
                onPlay={(s) => onPlay(s, songs)}
                onShowLyric={onShowLyric}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
};

// ===== 搜索面板 =====
const SearchPane = ({
  keyword, setKeyword, onSubmit, runSearch, onClearSearchCache, query, state,
  onOpenAlbum, onOpenPlaylist, onPlay, onTogglePlayback, onShowLyric, isPlaying, isPaused,
  sourceOptions, defaultSourceLabels, selectedSources, onSourcesChange, sourcesReady,
}) => {
  const allSongs = state.data?.songs || [];
  const pendingSources = state.data?.pending_sources || [];
  const albums = state.data?.albums || [];
  const playlists = state.data?.playlists || [];
  const feedback = useFeedback();
  const [autoPlayQuery, setAutoPlayQuery] = useState('');
  // ===== 搜索框补全(与顶部全局搜索栏同一套实现) =====
  // 这里只负责"输入框旁边的那个下拉":去抖/丢弃陈旧响应/失败静默都在
  // useSearchSuggestions 里,键盘规则来自 resolveSuggestionKey —— 两处共用一份,
  // 免得以后只修好一边。
  const suggestRootRef = useRef(null);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestActive, setSuggestActive] = useState(-1);
  const suggestEnabled = suggestOpen && shouldShowSearchSuggest(keyword);
  const suggestState = useSearchSuggestions(keyword, { enabled: suggestEnabled });
  const suggestTerms = useMemo(
    () => toSuggestTerms({ terms: suggestState.terms }),
    [suggestState.terms],
  );
  const suggestQuery = keyword.trim();
  const suggestItemCount = suggestEnabled ? suggestionMenuCount(suggestQuery, suggestTerms) : 0;

  const closeSuggest = () => { setSuggestOpen(false); setSuggestActive(-1); };
  const pickSuggest = (name) => {
    closeSuggest();
    if (!name) return;
    setAutoPlayQuery('');
    if (runSearch) runSearch(name);
  };

  // 安卓返回键 / 浏览器后退:先收补全下拉,而不是直接退页/退站。
  // ★ active 必须是 suggestEnabled(下拉真的在屏幕上),不能是 suggestOpen:
  //   开着的状态在空输入/粘贴链接时并不显示任何东西,若也压一层,用户按返回
  //   会觉得"按了没反应"(那层收掉了但界面上什么都看不见)。
  // 用独立的层名,避免与顶栏那条 'topbar-suggest' 互相摘错(返回栈按 id 精确移除)。
  useBackLayer({
    active: suggestEnabled,
    name: 'download-search-suggest',
    onBack: closeSuggest,
  });
  const recognitionRef = useRef({ recorder: null, stream: null, chunks: [], timer: null, failed: false });
  const mountedRef = useRef(true);
  const [recognition, setRecognition] = useState({ phase: 'idle', message: '' });
  const rawSuggestionKeyword = keyword.trim();
  const clearCacheKeyword = (rawSuggestionKeyword || query || '').trim();
  const recognitionStatus = useQuery(['musicdl-recognition-status'], getRecognitionStatus, {
    refetchOnWindowFocus: false,
    staleTime: 5 * 60 * 1000,
  });
  const recognitionDisabled = recognitionStatus.data && recognitionStatus.data.enabled === false;

  const cleanupRecognitionResources = useCallback(() => {
    const current = recognitionRef.current;
    if (current.timer) window.clearTimeout(current.timer);
    if (current.stream) current.stream.getTracks().forEach((track) => track.stop());
    recognitionRef.current = { recorder: null, stream: null, chunks: [], timer: null, failed: false };
  }, []);

  const stopRecognition = useCallback(() => {
    const { recorder } = recognitionRef.current;
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
      return;
    }
    cleanupRecognitionResources();
  }, [cleanupRecognitionResources]);

  useEffect(() => () => {
    mountedRef.current = false;
    cleanupRecognitionResources();
  }, [cleanupRecognitionResources]);

  const handleRecognitionClick = async () => {
    if (recognition.phase === 'recording') { stopRecognition(); return; }
    if (recognition.phase === 'uploading') return;
    if (recognitionStatus.isLoading && !recognitionStatus.data) {
      setRecognition({ phase: 'checking', message: '正在确认识曲服务状态' });
      window.setTimeout(() => setRecognition((current) => (
        current.message === '正在确认识曲服务状态' ? { phase: 'idle', message: '' } : current
      )), 1200);
      return;
    }
    if (recognitionDisabled) {
      const msg = recognitionStatus.data?.error || '听歌识曲未启用';
      setRecognition({ phase: 'error', message: msg });
      feedback.error(msg);
      return;
    }

    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.getUserMedia || typeof window.MediaRecorder === 'undefined') {
      feedback.error('当前浏览器不支持录音识曲');
      return;
    }

    try {
      const stream = await mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const mimeType = pickRecognitionMimeType();
      const recorder = new window.MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recognitionRef.current = { recorder, stream, chunks: [], timer: null, failed: false };

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) recognitionRef.current.chunks.push(event.data);
      };
      recorder.onerror = () => {
        recognitionRef.current.failed = true;
        cleanupRecognitionResources();
        if (!mountedRef.current) return;
        setRecognition({ phase: 'error', message: '录音失败，请重新授权麦克风后再试' });
        feedback.error('录音失败，请重新授权麦克风后再试');
      };
      recorder.onstop = async () => {
        const current = recognitionRef.current;
        const chunks = current.chunks.slice();
        const failed = current.failed;
        const blobType = recorder.mimeType || mimeType || 'audio/webm';
        cleanupRecognitionResources();
        if (failed || !mountedRef.current) return;
        const blob = new Blob(chunks, { type: blobType });
        if (!blob.size) {
          feedback.error('没有录到声音，请再试一次');
          return;
        }
        const maxBytes = Number(recognitionStatus.data?.max_bytes || 0);
        if (maxBytes > 0 && blob.size > maxBytes) {
          const limitText = formatRecognitionBytes(maxBytes);
          feedback.error(limitText ? `录音过大，单次上限 ${limitText}` : '录音过大，请缩短后再试');
          return;
        }
        setRecognition({ phase: 'uploading', message: '正在识别这段声音' });
        try {
          const data = await recognizeAudio(blob);
          if (!mountedRef.current) return;
          if (!data?.matched) {
            const msg = data?.error || '没有识别到歌曲，可以再录一段更清晰的';
            setRecognition({ phase: 'error', message: msg });
            feedback.error(msg);
            return;
          }
          const result = data.result || {};
          const nextQuery = (data.query || [result.title, result.artist].filter(Boolean).join(' ')).trim();
          if (!nextQuery) {
            feedback.error('识别到了结果，但没有可搜索的歌名');
            return;
          }
          setKeyword(nextQuery);
          setAutoPlayQuery(nextQuery);
          if (runSearch) runSearch(nextQuery);
          const foundText = result.artist ? `${result.title || nextQuery} · ${result.artist}` : (result.title || nextQuery);
          setRecognition({ phase: 'success', message: `识别到 ${foundText}` });
          feedback.success('识别成功，正在搜索');
        } catch (err) {
          if (!mountedRef.current) return;
          feedback.error(recognitionErrorMessage(err));
        }
      };

      recorder.start(1000);
      recognitionRef.current.timer = window.setTimeout(stopRecognition, RECOGNITION_RECORD_MS);
      setRecognition({ phase: 'recording', message: '正在录音识曲' });
    } catch (err) {
      cleanupRecognitionResources();
      feedback.error(err?.name === 'NotAllowedError' ? '麦克风权限被拒绝' : recognitionErrorMessage(err));
    }
  };

  const history = useQuery(['search-history'], getSearchHistory, {
    refetchOnWindowFocus: false,
    staleTime: 60 * 1000,
  });
  useEffect(() => {
    if (query) history.refetch();
    // 有意只依赖 query:目的是"每次发起新搜索时刷一次最近搜索"。
    // history 是 react-query 的结果对象,每次渲染都是新引用;把它列进来会让
    // 本 effect 每次渲染都 refetch 一次 —— 而 refetch 本身又会触发重渲染,
    // 直接变成无限请求循环。refetch 是稳定方法,不需要进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上:history 进依赖会造成无限 refetch
  }, [query]);

  const [clearingSearchCache, setClearingSearchCache] = useState(false);

  const onChipSearch = (kw) => { setAutoPlayQuery(''); if (runSearch) runSearch(kw); };
  const onChipDelete = async (kw, e) => {
    e.stopPropagation();
    try {
      await clearSearchHistory(kw);
      history.refetch();
    } catch {
      feedback.error('删除搜索记录失败，请稍后重试');
    }
  };
  const onClearAll = async () => {
    const ok = await feedback.confirm({
      title: '清空最近搜索？',
      body: '只清空当前账号的搜索记录，不影响歌单或曲库。',
      confirmLabel: '清空',
      danger: true,
    });
    if (!ok) return;
    try {
      await clearSearchHistory();
      history.refetch();
      feedback.success('最近搜索已清空');
    } catch {
      feedback.error('清空搜索记录失败，请稍后重试');
    }
  };
  const handleClearSearchCache = async () => {
    const k = clearCacheKeyword;
    if (!k || clearingSearchCache) return;
    setClearingSearchCache(true);
    try {
      await onClearSearchCache?.(k);
      feedback.success('搜索缓存已清理，正在重新搜索');
    } catch (err) {
      feedback.error(err?.response?.data?.error || err?.message || '搜索缓存清理失败');
    } finally {
      setClearingSearchCache(false);
    }
  };

  const historyItems = history.data || [];
  const [sortMode, setSortMode] = useState('recommended');
  // 当前结果分类(单曲/专辑/歌单)。切到某类后,下一次搜索若该类没有结果,
  // 由下面的 effect 回退到第一个有结果的分类,避免停在空白页。
  const [resultTab, setResultTab] = useState('songs');

  const originalIndex = new Map(allSongs.map((s, i) => [songIdentityKey(s), i]));

  const fieldValue = (s, field) => {
    if (field === 'size') return s.size || 0;
    if (field === 'quality') return Number(s.bitrate || 0) || 0;
    if (field === 'relevance') return -(originalIndex.get(songIdentityKey(s)) ?? 0);
    return originalIndex.get(songIdentityKey(s)) ?? 0;
  };

  // 搜索页不自动验活:先展示候选,用户点「验」/播放/下载时再解析单首。
  const songs = allSongs
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      const preset = SORT_PRESETS[sortMode] || SORT_PRESETS.recommended;
      const cmp = fieldValue(a.s, preset.field) - fieldValue(b.s, preset.field);
      if (cmp !== 0) return preset.order === 'asc' ? cmp : -cmp;
      if (preset.field !== 'quality') {
        const qa = Number(a.s.bitrate || 0) || 0;
        const qb = Number(b.s.bitrate || 0) || 0;
        if (qa !== qb) return qb - qa;
      }
      return a.i - b.i;
    })
    .map((x) => x.s);

  const hasCurrentSearchResult = !!query && state.data?.keyword === query;

  // ===== 结果分类:只显示"有结果"的分类 =====
  // 空分类不占一个永远点不出东西的 Tab;若当前分类在新结果里消失了,
  // activeResultTab 立刻回退到第一个有结果的分类(effect 同步 state,
  // 这样之后该类重新有结果时不会莫名其妙跳回去)。
  const resultCounts = { songs: songs.length, albums: albums.length, playlists: playlists.length };
  const resultTabValues = availableResultTabs(resultCounts);
  const resultTabKey = resultTabValues.join(',');
  const activeResultTab = resolveResultTab(resultTab, resultTabValues);

  useEffect(() => {
    // 完全没有结果时保留用户选的分类,等下次有结果再恢复;
    // 展示层已经回退到「单曲」(activeResultTab),不会出现空白。
    if (resultTabValues.length === 0) return;
    if (resultTabValues.includes(resultTab)) return;
    setResultTab(resultTabValues[0]);
    // 只依赖"有哪些分类有结果"的字符串快照与当前分类:
    // resultTabValues 是每次渲染的新数组,列进来会让本 effect 每渲染必跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上
  }, [resultTabKey, resultTab]);

  useEffect(() => {
    if (!autoPlayQuery || query !== autoPlayQuery || !hasCurrentSearchResult) return;
    if (songs.length > 0) {
      onPlay(songs[0], songs);
      setAutoPlayQuery('');
      return;
    }
    const searchFinishedWithoutSongs = !state.isLoading && allSongs.length === 0;
    if (state.isError || state.data?.error || searchFinishedWithoutSongs) setAutoPlayQuery('');
  }, [
    allSongs.length, autoPlayQuery, hasCurrentSearchResult, onPlay, query, songs,
    state.data?.error, state.isError, state.isLoading,
  ]);

  // ===== 状态表达:只有阻断性错误用 banner,其余一律内联一行 =====
  const banner = (() => {
    if (state.isError) {
      return { tone: 'error', text: `搜索失败:${String(state.error?.message || state.error || '请稍后重试')}` };
    }
    if (state.data?.error) {
      return { tone: 'error', text: state.data.error };
    }
    if (hasCurrentSearchResult && songs.length === 0 && state.data?.songsError) {
      const sideResults = [
        playlists.length ? `${playlists.length} 张歌单` : '',
        albums.length ? `${albums.length} 张专辑` : '',
      ].filter(Boolean).join('、');
      return {
        tone: 'error',
        text: `歌曲搜索失败:${state.data.songsError}${sideResults ? `(${sideResults}仍可查看，切上方分类)` : ''}`,
      };
    }
    return null;
  })();

  const inlineStatus = (() => {
    if (state.isLoading) return { loading: true, text: `正在搜索「${query}」…` };
    if (hasCurrentSearchResult) {
      const parts = [];
      if (playlists.length) parts.push(`${playlists.length} 张歌单`);
      if (albums.length) parts.push(`${albums.length} 张专辑`);
      parts.push(`${songs.length} 首歌曲`);
      return { text: `找到 ${parts.join(' · ')}。点单首「验」可测真实音质。` };
    }
    return null;
  })();

  const isStale = state.isFetching && !hasCurrentSearchResult && allSongs.length > 0;

  return (
    <div>
      {/* 搜索表单:一个搜索框 + 识曲 + 搜索,固定一行,窄屏也不换行。
          ★ 2026-12 重做(用户报「现在的搜索框乱七八糟的」):
            ① 输入框改用顶栏同款外观(ui/searchField),两处不再两副长相;
            ② 原来这里挤了四个控件(输入 / 识曲 / 搜索 / 清缓存),手机上换行后
               「清缓存」单独掉到下一行最左边,像一排散落的按钮。现在主行只留
               「输入 + 识曲 + 搜索」;清理缓存是低频维护动作,挪到结果状态行右侧,
               有搜索词时才出现,不再和主动作抢位置;
            ③ 输入框用 `min-w-0` 而不是 `min-w-[12rem]`:后者在 320~360px 宽度下
               放不下三个控件,必然把按钮挤到第二行。 */}
      <form onSubmit={(e) => { setAutoPlayQuery(''); closeSuggest(); onSubmit(e); }} className="mb-3" role="search">
        <div className="flex items-center gap-2">
          <div ref={suggestRootRef} className="relative min-w-0 flex-1">
            <Search size={18} className={SEARCH_FIELD_ICON_CLASS} aria-hidden="true" />
            <input
              type="search"
              value={keyword}
              onChange={(e) => {
                setAutoPlayQuery('');
                setKeyword(e.target.value);
                // 输入就打开(链路是否真的发请求由 shouldShowSearchSuggest 决定)。
                setSuggestOpen(true);
                setSuggestActive(-1);
              }}
              onFocus={() => setSuggestOpen(true)}
              onBlur={() => window.setTimeout(() => {
                // 与 TopBar 一致:靠"焦点是否还落在本块内"判定,而不是 120ms 盲等。
                if (!suggestRootRef.current?.contains(document.activeElement)) closeSuggest();
              }, 100)}
              onKeyDown={(e) => {
                // 中文输入法上屏回车不应触发搜索
                if (e.key === 'Enter' && e.nativeEvent.isComposing) { e.preventDefault(); return; }
                // 补全下拉的 ↑↓/Enter/Esc 与顶部搜索栏共用同一条规则。
                // ★ 但下拉**没显示时**必须把按键原样放行:
                //   `type=search` 的原生行为里 Esc = 清空输入框,而 TopBar 用的是
                //   `type="search"` 且此前没有任何 keydown 拦截 —— 若在这里无条件
                //   preventDefault,Esc 就会被吞掉,清空功能凭空消失(改 bug 不许改变
                //   原有行为)。只有下拉真的开着时,Esc 才归"收起下拉"。
                const decision = resolveSuggestionKey(e, {
                  itemCount: suggestEnabled ? suggestItemCount : 0,
                  activeIndex: suggestEnabled ? suggestActive : -1,
                });
                if (!decision.handled) return;
                e.preventDefault();
                if (decision.action === 'close') { closeSuggest(); return; }
                if (decision.action === 'focus') { setSuggestActive(decision.nextIndex); return; }
                if (decision.action === 'pick') {
                  pickSuggest(pickSuggestionName({
                    query: suggestQuery,
                    terms: suggestTerms,
                    activeIndex: suggestActive,
                  }));
                }
              }}
              placeholder="输入歌名 / 歌手 / 歌词，或粘贴链接"
              aria-label="搜索歌名、歌手或歌词"
              role="combobox"
              aria-expanded={suggestEnabled}
              aria-haspopup="listbox"
              aria-controls="download-search-listbox"
              aria-autocomplete="list"
              aria-activedescendant={suggestActive >= 0 ? `download-search-opt-${suggestActive}` : undefined}
              enterKeyHint="search"
              className={SEARCH_FIELD_INPUT_CLASS}
            />
            {suggestEnabled && (
              <SearchSuggestionList
                query={suggestQuery}
                terms={suggestTerms}
                loading={suggestState.loading}
                open={suggestEnabled}
                activeIndex={suggestActive}
                onActiveIndexChange={setSuggestActive}
                onPick={pickSuggest}
                listId="download-search-listbox"
                ariaLabel="搜索建议"
              />
            )}
          </div>
          <Button
            variant="outline"
            size="lg"
            iconOnly
            onClick={handleRecognitionClick}
            disabled={recognition.phase === 'uploading'}
            aria-label={recognitionDisabled ? '听歌识曲未启用' : recognition.phase === 'recording' ? '停止录音并识别' : '听歌识曲'}
            title={recognitionDisabled ? '听歌识曲未启用' : recognition.phase === 'recording' ? '停止录音并识别' : '听歌识曲'}
            className={cn(
              'flex-shrink-0',
              recognition.phase === 'recording' ? 'border-destructive text-destructive-text' : '',
            )}
          >
            {recognition.phase === 'recording' ? <Square size={16} fill="currentColor" /> : <Mic size={18} />}
          </Button>
          <Button type="submit" variant="primary" size="lg" className="flex-shrink-0">搜索</Button>
        </div>
      </form>

      {/* 识曲进行中的状态:内联一行,不再占一条彩色横幅 */}
      {recognition.phase !== 'idle' && (
        <StatusLine
          tone={recognition.phase === 'error' ? 'error' : recognition.phase === 'success' ? 'success' : 'neutral'}
          loading={['checking', 'recording', 'uploading'].includes(recognition.phase)}
          className="mb-2"
        >
          {recognition.message}
        </StatusLine>
      )}

      {/* 来源筛选(Combobox,多选):决定这次搜索扇出哪些平台。
          单独一行而不是塞进上面的搜索主行 —— 320~360px 宽度下三个控件已经是
          极限,再加一个必然把「搜索」按钮挤到第二行(2026-12 刚因此重排过一次)。
          默认档 = 不传 sources,与加这个控件之前的行为逐字节一致。 */}
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <Combobox
          label="来源"
          value={selectedSources}
          options={sourceOptions}
          onChange={onSourcesChange}
          allLabel="默认来源"
          allHint={defaultSourceLabels.length
            ? `内置 ${defaultSourceLabels.length} 个源：${defaultSourceLabels.join('、')}`
            : '使用后端内置的默认源'}
          disabled={!sourcesReady || sourceOptions.length === 0}
          width="w-72"
        />
        {selectedSources.length > 0 && (
          <span className="type-micro text-muted-foreground">
            只搜索所选平台（切换后会按新来源重新搜索）
          </span>
        )}
      </div>

      {!query && (
        <RecentSearches
          items={historyItems}
          onPick={onChipSearch}
          onDelete={onChipDelete}
          onClearAll={onClearAll}
        />
      )}

      {/* 状态区:一行内解决。左侧是搜索状态(只有阻断性错误才带边框),
          右侧是低频的「清理缓存重搜」—— 搜索过之后才出现,不再常驻在主动作旁边。
          它原来是一个只有刷新图标的图标按钮,和「搜索」并排,容易被当成"重新搜索"。 */}
      {(banner || inlineStatus || (query && clearCacheKeyword)) && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="min-w-0 flex-1">
            {banner ? (
              <StatusLine tone={banner.tone} layout="banner">{banner.text}</StatusLine>
            ) : inlineStatus ? (
              <StatusLine loading={inlineStatus.loading}>{inlineStatus.text}</StatusLine>
            ) : null}
          </div>
          {query && clearCacheKeyword && (
            <Button
              variant="link"
              size="sm"
              onClick={handleClearSearchCache}
              loading={clearingSearchCache}
              disabled={state.isLoading}
              title={`清理「${clearCacheKeyword}」的缓存并重搜`}
              className="flex-shrink-0"
            >
              清理缓存重搜
            </Button>
          )}
        </div>
      )}
      {pendingSources.length > 0 && (
        <StatusLine tone="neutral" className="mb-3">
          还有 {pendingSources.length} 个源在后台补齐({pendingSources.map(sourceLabel).join('、')}),结果会自动刷新
        </StatusLine>
      )}

      {/* 结果分类切换:单曲 / 专辑 / 歌单 分段控件,不再三块平铺。
          只有一个分类有结果时不显示(没得切,分类自身的标题已经说明了类型)。 */}
      {resultTabValues.length > 1 && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Segmented
            value={activeResultTab}
            onChange={setResultTab}
            options={RESULT_TABS
              .filter((tab) => resultCounts[tab.value] > 0)
              .map((tab) => ({
                value: tab.value,
                label: `${tab.label} ${resultCounts[tab.value]}`,
              }))}
            label="搜索结果分类"
          />
        </div>
      )}

      {activeResultTab === 'playlists' && playlists.length > 0 && (
        <div className="mb-5">
          <SearchPlaylistRow playlists={playlists} onOpen={onOpenPlaylist} />
        </div>
      )}

      {activeResultTab === 'albums' && albums.length > 0 && (
        <div className="mb-5">
          <SearchAlbumRow albums={albums} onOpen={onOpenAlbum} />
        </div>
      )}

      {/* 歌曲区:标题行内放排序分段控件,不再用三张大卡片 */}
      {activeResultTab === 'songs'
        && (songs.length > 0 || (hasCurrentSearchResult && !state.isLoading)) && (
        <section
          aria-labelledby="search-songs-title"
          className={cn('transition-opacity duration-base', isStale && 'pointer-events-none opacity-50')}
          aria-busy={isStale || undefined}
        >
          <SectionHeader
            id="search-songs-title"
            title="歌曲"
            count={songs.length ? `${songs.length} 首` : undefined}
            actions={songs.length > 1 ? (
              <Segmented
                value={sortMode}
                onChange={setSortMode}
                options={SORT_OPTIONS}
                size="sm"
                label="排序方式"
              />
            ) : null}
          />
          {songs.length === 0 ? (
            <EmptyState
              icon={Search}
              title="没有找到结果"
              description="可以换成「歌手 歌名」再试，或粘贴歌曲/歌单链接。"
            />
          ) : (
            <>
              <SongListHeader />
              <div className="space-y-0.5">
                {songs.map((song, idx) => (
                  <SongRow
                    key={songIdentityKey(song)}
                    song={song}
                    index={idx}
                    isPlaying={isPlaying(song)}
                    isPaused={isPaused}
                    onTogglePlayback={onTogglePlayback}
                    onPlay={(s) => onPlay(s, songs)}
                    onShowLyric={onShowLyric}
                    lyricQuery={query}
                  />
                ))}
              </div>
            </>
          )}
        </section>
      )}

      {/* 还没搜过:给一个明确的起点,而不是空白页 */}
      {!query && historyItems.length === 0 && (
        <EmptyState
          icon={Search}
          title="搜全网，存到你的曲库"
          description="支持歌名、歌手、歌词片段，也能直接粘贴网易云/QQ 的歌曲或歌单链接。"
        />
      )}
    </div>
  );
};

// ===== 歌词弹窗 =====
// 组件本体与加载状态机已抽到 useSongLyric.jsx(三个页面共用,见那里的说明)。

// ===== 页面 =====
const Download = ({ downloadRequest }) => {
  const { play, isPlaying, isPaused, togglePlay } = usePlayer();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('search');
  const [keyword, setKeyword] = useState('');
  const [query, setQuery] = useState('');
  const [openPlaylist, setOpenPlaylist] = useState(null);
  const [openAlbum, setOpenAlbum] = useState(null);
  const songLyric = useSongLyric();
  // searchNonce 必须在使用它的 useQuery **之前**声明（否则是 TDZ，会直接抛
  // "Cannot access 'searchNonce' before initialization"，整个找歌页白屏）。
  // 语义见 submitSearch 上的注释：同一个词再搜一次 = 一次真正的新查询。
  const [searchNonce, setSearchNonce] = useState(0);

  // ===== 来源筛选(Combobox) =====
  // 空数组 = **默认来源**:不向后端传 sources,后端按内置默认扇出 —— 与加这个
  // 控件之前的行为逐字节一致。非空 = 只搜所选平台(请求带重复的 sources 参数)。
  // 选择按设备持久化(utils/searchSources.js),刷新/切页不丢;读失败按默认处理。
  const [searchSources, setSearchSources] = useState(() => readSearchSources());
  useEffect(() => { writeSearchSources(searchSources); }, [searchSources]);

  // 源清单来自后端(/api/v1/sources),不在前端抄一份:源增减时界面自动跟上。
  const sourcesQuery = useQuery(['musicdl-sources'], getSources, {
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 60 * 60 * 1000,
  });
  const sourceOptions = useMemo(
    () => (sourcesQuery.data?.all || []).map((value) => ({ value, label: sourceLabel(value) })),
    [sourcesQuery.data],
  );
  const defaultSourceLabels = useMemo(
    () => (sourcesQuery.data?.default || []).map((value) => sourceLabel(value)),
    [sourcesQuery.data],
  );
  // 勾选顺序不参与请求/缓存身份:统一按后端 all 清单的顺序落库。
  // 否则「先点酷狗再点网易」与反过来会生成两组 sources 顺序,后端缓存键也随之
  // 分裂(见 json_api.go 的 searchCacheKey),同样的选择却要重复搜一遍。
  const handleSourcesChange = useCallback((next) => {
    const wanted = new Set((Array.isArray(next) ? next : []).filter(Boolean));
    const known = sourceOptions
      .map((opt) => opt.value)
      .filter((value) => wanted.has(value));
    const unknown = [...wanted].filter(
      (value) => !sourceOptions.some((opt) => opt.value === value),
    );
    setSearchSources([...known, ...unknown]);
  }, [sourceOptions]);
  const sourcesKey = searchSourcesKey(searchSources);

  useEffect(() => {
    const kw = downloadRequest?.keyword;
    if (kw) {
      setTab('search');
      setOpenPlaylist(null);
      setOpenAlbum(null);
      setKeyword(kw);
      setQuery(kw);
    }
    // 有意只依赖 ts:downloadRequest 是外部推来的"去下载"请求对象,
    // ts 是它的唯一变化标识。keyword 等字段与 ts 同批写入,读它们不会独立变化;
    // 反过来若把 setKeyword/setQuery 等放进依赖,每次渲染的 setter 引用变化
    // 都会重跑这段"预填搜索词"逻辑,把用户正在编辑的输入框覆盖掉。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上:ts 是唯一的"新请求"标识
  }, [downloadRequest?.ts]);

  const search = useQuery(
    searchQueryKey(query, searchNonce, sourcesKey),
    () => searchSongsLyricsAndAlbums(query, searchSources),
    {
      enabled: tab === 'search' && !!query,
      keepPreviousData: true,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      staleTime: 5 * 60 * 1000,
    }
  );
  useCachedRefresh(search, tab === 'search' && !!query);

  // 慢源补齐:后端返回 pending_sources 时说明它们还在后台跑,跑完写进 24h 缓存。
  //
  // ★ 真实事故(2026-11-27, 用户报「还有 4 个源在后台补齐,结果会自动刷新 / 实际上并没有刷新」):
  //   旧写法把"下一轮"寄托在 effect 依赖 `[pendingSourcesKey]` 上。可补拉回来的
  //   pending_sources 与上一轮**完全一样**(后台那会儿还没跑完),key 不变 → effect 不重跑
  //   → 计时器再也没被安排。生产日志里就只看到一次补拉(20:12:22),之后再无请求,
  //   而后台其实在 20:14:32 就把 60 首写进缓存了 —— 前端早已不再来取。
  //   现在改由 pendingSourcesPoller 自己在到点时重新武装,不再依赖 state 变化;
  //   同时轮询窗口 150s → 300s(实测补齐要 2.5 分钟, 6×25s 就差几秒)。
  const pendingSources = search.data?.pending_sources || [];
  const pendingSourcesKey = pendingSources.join(',');
  const searchRefetchRef = useRef(search.refetch);
  searchRefetchRef.current = search.refetch;
  const pendingPollerRef = useRef(null);
  if (!pendingPollerRef.current) {
    pendingPollerRef.current = createPendingSourcesPoller({
      refetch: () => searchRefetchRef.current?.(),
    });
  }
  // 搜索身份 = 关键词 + 重搜 nonce + 来源集合。换搜索/重搜/换来源时计数清零,
  // 否则新一批慢源会继承上一次用剩的次数,表现为"新搜索的提示几秒就自己消失了"。
  const searchIdentity = `${query}\u0000${searchNonce}\u0000${sourcesKey}`;
  useEffect(() => {
    pendingPollerRef.current?.update({ identity: searchIdentity, pendingKey: pendingSourcesKey });
  }, [searchIdentity, pendingSourcesKey]);
  useEffect(() => () => {
    // 离开找歌页(组件卸载)时停表,避免对着已消失的 query 空转。
    pendingPollerRef.current?.stop();
  }, []);

  const recommend = useQuery(
    ['musicdl-recommend'],
    () => getRecommend(['netease', 'qq']),
    { enabled: tab === 'discover', refetchOnWindowFocus: false, staleTime: 5 * 60 * 1000 }
  );
  useCachedRefresh(recommend, tab === 'discover');

  const playlistDetail = useQuery(
    ['musicdl-playlist', openPlaylist?.id, openPlaylist?.source],
    () => getPlaylistDetail(openPlaylist.id, openPlaylist.source),
    { enabled: !!openPlaylist, refetchOnWindowFocus: false, staleTime: 5 * 60 * 1000 }
  );
  useCachedRefresh(playlistDetail, !!openPlaylist);

  const albumDetail = useQuery(
    ['musicdl-album', openAlbum?.id, openAlbum?.source],
    () => getAlbumDetail(openAlbum.id, openAlbum.source),
    { enabled: tab === 'search' && !!openAlbum, refetchOnWindowFocus: false, staleTime: 5 * 60 * 1000 }
  );
  useCachedRefresh(albumDetail, tab === 'search' && !!openAlbum);

  // 同一关键词「再搜一次」必须真的重新请求。
  //
  // ★ 真实事故（用户报「其他页面的搜索要点好几次才会搜索」）：
  //   原来的 handleSearch 只有 `if (k) setQuery(k)`。而：
  //     ① setQuery 传相同字符串时 React 直接 bail out，**不触发重渲染**；
  //     ② 即使触发了，query 的 key 没变、staleTime 又是 5 分钟，
  //        react-query 认为数据新鲜 → 不发请求。
  //   于是用户点一次没反应、再点还是没反应，只能反复点到缓存刚好过期 ——
  //   这就是「要点好几次」。
  //
  //   修法：每次**提交**搜索动作让 searchNonce +1（上面已声明），它参与 query key，
  //   保证"同样的词再搜一次"是一次真正的新查询（也会走 loading 态，用户有反馈）。
  const submitSearch = useCallback((kw) => {
    const k = String(kw || '').trim();
    if (!k) return;
    setKeyword(k);
    // 这里必须**无条件** setQuery + 递增 nonce：
    //   · 词变了 → key 里的 keyword 变，正常发新查询；
    //   · 词没变 → key 里的 nonce 变，同样是一次新查询。
    // 不要写成"只在词变了才 setQuery"——那正是"点好几次才搜索"的成因。
    setQuery(k);
    setSearchNonce((n) => n + 1);
  }, []);

  const handleSearch = (e) => {
    e.preventDefault();
    submitSearch(keyword);
  };

  const runSearch = submitSearch;

  const handleClearSearchCache = useCallback(async (kw) => {
    const k = (kw || query || '').trim();
    if (!k) return;
    const types = SEARCH_LINK_RE.test(k) ? ['song'] : ['song', 'lyric', 'album', 'playlist'];
    // 当前这次查询的完整 key（含 nonce 与来源集合）。清缓存必须同时清掉"带 nonce
    // 的这一条"，否则 invalidate 打不到真正在用的那个 key，界面会继续显示旧结果。
    // sources 也必须带上:后端按 sources 分别缓存,不带就只清了默认来源那一行,
    // 而当前筛选的子集缓存仍在 24h 内,重搜回来还是旧内容(看起来"清理没生效")。
    const currentKey = searchQueryKey(query, searchNonce, sourcesKey);
    await queryClient.cancelQueries(currentKey, { exact: true });
    await clearSearchCache(k, { types, sources: searchSources });
    if (k !== query) {
      queryClient.removeQueries(['musicdl-search', 'combined', k]);
      setQuery(k);
      setSearchNonce((n) => n + 1);
      return;
    }
    await queryClient.invalidateQueries(currentKey, { exact: true });
    // 递增 nonce 再搜一次：确保拿的是**新**数据，而不是被缓存挡住的旧结果。
    setSearchNonce((n) => n + 1);
  }, [query, queryClient, searchNonce, searchSources, sourcesKey]);

  const handlePlay = (song, list) => play(song, list);

  const handleShowLyric = songLyric.open;

  const switchTab = (next) => {
    setTab(next);
    setOpenPlaylist(null);
    setOpenAlbum(null);
  };

  return (
    <div>
      <PageHeader
        title="找歌"
        subtitle="搜全网多源，存到你的服务器曲库或本机，随时离线听"
      />

      {/* 视图切换:紧凑分段,替代两个药丸大按钮 */}
      <div className="mb-5">
        <Segmented
          value={tab}
          onChange={switchTab}
          options={TABS}
          size="md"
          label="搜索或推荐"
        />
      </div>

      {tab === 'search' && !openAlbum && !openPlaylist && (
        <SearchPane
          keyword={keyword}
          setKeyword={setKeyword}
          onSubmit={handleSearch}
          runSearch={runSearch}
          onClearSearchCache={handleClearSearchCache}
          query={query}
          state={search}
          onOpenAlbum={setOpenAlbum}
          onOpenPlaylist={setOpenPlaylist}
          onPlay={handlePlay}
          onTogglePlayback={togglePlay}
          onShowLyric={handleShowLyric}
          isPlaying={isPlaying}
          isPaused={isPaused}
          sourceOptions={sourceOptions}
          defaultSourceLabels={defaultSourceLabels}
          selectedSources={searchSources}
          onSourcesChange={handleSourcesChange}
          sourcesReady={Boolean(sourcesQuery.data)}
        />
      )}

      {tab === 'search' && openAlbum && (
        <RemoteCollectionDetail
          meta={openAlbum}
          kind="album"
          state={albumDetail}
          onBack={() => setOpenAlbum(null)}
          onPlay={handlePlay}
          onTogglePlayback={togglePlay}
          onShowLyric={handleShowLyric}
          isPlaying={isPlaying}
          isPaused={isPaused}
        />
      )}

      {tab === 'search' && openPlaylist && (
        <RemoteCollectionDetail
          meta={openPlaylist}
          kind="playlist"
          state={playlistDetail}
          onBack={() => setOpenPlaylist(null)}
          backLabel="返回搜索结果"
          contextLabel="歌单"
          onPlay={handlePlay}
          onTogglePlayback={togglePlay}
          onShowLyric={handleShowLyric}
          isPlaying={isPlaying}
          isPaused={isPaused}
        />
      )}

      {tab === 'discover' && !openPlaylist && (
        <DiscoverPane state={recommend} onOpen={setOpenPlaylist} onRetry={() => recommend.refetch()} />
      )}

      {tab === 'discover' && openPlaylist && (
        <RemoteCollectionDetail
          meta={openPlaylist}
          state={playlistDetail}
          onBack={() => setOpenPlaylist(null)}
          onPlay={handlePlay}
          onTogglePlayback={togglePlay}
          onShowLyric={handleShowLyric}
          isPlaying={isPlaying}
          isPaused={isPaused}
        />
      )}

      <LyricDialog {...songLyric.viewProps} />
    </div>
  );
};

export default Download;
