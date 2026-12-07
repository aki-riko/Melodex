import { useRef, useState, useMemo } from 'react';
import { useQuery, useQueryClient } from 'react-query';
import { ChevronLeft, Disc3, Download, Play, RotateCw, Search, Upload } from 'lucide-react';
import SongRow, { SongListHeader } from './SongRow';
import { usePlayer } from '../contexts/PlayerContext';
import { useFeedback } from '../contexts/FeedbackContext';
import { getLocalMusic, deleteLocalMusic, uploadLocalMusic, coverProxyUrl } from '../services/musicdl';
import LoadingState from './LoadingState';
import CoverMosaic from './CoverMosaic';
import { useCachedRefresh } from '../hooks/useCachedRefresh';
import { usePageSongFilter } from '../hooks/useSongFilter';
import { useProgressiveList } from '../hooks/useProgressiveList';
import { songIdentityKey } from '../utils/songIdentity';
import Button from '../ui/Button';
import Segmented from '../ui/Segmented';
import StatusLine from '../ui/StatusLine';
import EmptyState from '../ui/EmptyState';
import DetailHeader from '../ui/DetailHeader';
import { cn } from '../ui/cn';
import { pushRouteEntry } from '../contexts/routeHistory.js';

const UNKNOWN_ALBUM = '未知专辑';

// 每页曲目数。旧实现用 `limit: 0` 一次拉全量(实测 632 首),首屏要等整库序列化完才出第一行;
// 现在首屏只要 100 首,其余用「加载更多」按 offset 增量追加。
const PAGE_SIZE = 100;
// 专辑详情未打开时的占位。必须是**稳定引用** —— 每次渲染新建空数组会让
// useProgressiveList 每次都当成「列表变了」,虽然它不重置 limit,
// 但保持引用稳定是这类 hook 的基本前提,免得以后加依赖时踩坑。
const EMPTY_SONGS = [];

// 跨页去重键:与 SongRow 的 key 取法一致。删除一页后 offset 会前移,
// 极端情况下后端可能返回已加载过的行,靠它兜住重复渲染。
const trackKey = (t) => songIdentityKey(t) || `${t?.source}-${t?.id}`;

// 把曲目按「专辑 + 专辑艺人」聚合。
// 旧实现只按 album 名分组,不同艺人的「未知专辑」会被合并成一张。
function groupByAlbum(tracks) {
  const map = new Map();
  for (const t of tracks) {
    const albumName = (t.album && t.album.trim()) || UNKNOWN_ALBUM;
    const artist = (t.album_artist || t.artist || '').trim();
    const key = `${albumName}\u0000${artist}`;
    if (!map.has(key)) map.set(key, { key, name: albumName, artist, songs: [] });
    map.get(key).songs.push(t);
  }
  return Array.from(map.values());
}

// 专辑封面:取专辑内首张有封面的歌(走 cover_proxy);无则 Disc 占位 + onError 回退。
function AlbumCover({ songs }) {
  const [failed, setFailed] = useState(false);
  const covered = (songs || []).find((s) => s && s.cover);
  if (!covered || failed) {
    return (
      <div className="flex aspect-square w-full items-center justify-center rounded-md bg-secondary">
        <Disc3 size={36} className="text-muted-foreground" aria-hidden="true" />
      </div>
    );
  }
  return (
    <div className="aspect-square w-full overflow-hidden rounded-md bg-secondary">
      <img
        src={coverProxyUrl(covered)}
        alt=""
        loading="lazy"
        className="h-full w-full object-cover transition-transform duration-slow ease-standard group-hover:scale-[1.03]"
        onError={() => setFailed(true)}
      />
    </div>
  );
}

// 已下载页:下载到服务器的音乐 + 上传文件,按 user_id 归属过滤。
export default function LocalMusic() {
  const { play, isPlaying, isPaused, togglePlay } = usePlayer();
  const feedback = useFeedback();
  const qc = useQueryClient();
  const fileRef = useRef(null);
  const [uploading, setUploading] = useState(false);
  const [view, setView] = useState('songs');
  const [openAlbum, setOpenAlbum] = useState(null);
  // 第一页仍走原来的 ['local-music-page'] 查询,这样 useCachedRefresh(后台扫描跑完自动补拉)
  // 与 qc.invalidateQueries(['local-music-page']) 的行为完全不变;
  // 后续页只做增量追加,刷新时清空回到第一页(可接受)。
  const localMusic = useQuery(['local-music-page'], () => getLocalMusic({ limit: PAGE_SIZE }), { staleTime: 0 });
  useCachedRefresh(localMusic);
  const { data, isLoading, isFetching } = localMusic;
  const primaryLoading = isLoading || (!data && isFetching);
  const [extraTracks, setExtraTracks] = useState([]);
  const [extraHasMore, setExtraHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 「下一页从哪开始」必须记请求游标,不能按下标数:删除一行会让列表变短,
  // 用长度当 offset 会把后面的歌整段跳过。按「已请求过的条数」累加才是对的。
  const extraOffsetRef = useRef(0);

  const baseTracks = useMemo(() => data?.tracks || [], [data]);
  // 合并第一页与增量页。服务端排序在两次请求之间可能变动(新文件落盘、删除),
  // 所以按身份键去重,避免同一首因 offset 前移而重复渲染。
  const tracks = useMemo(() => {
    const seen = new Set();
    const merged = [];
    for (const t of [...baseTracks, ...extraTracks]) {
      const key = trackKey(t);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(t);
    }
    return merged;
  }, [baseTracks, extraTracks]);
  const albums = useMemo(() => groupByAlbum(tracks), [tracks]);
  const totalCount = Number(data?.total) || tracks.length;

  // 顶部搜索框在本页 = 筛「已下载」（「其他页面的搜索应对应当前列表」）。
  // 专辑视图也走同一份过滤结果：筛歌词后按专辑分组，分组自然只剩命中的专辑。
  const filter = usePageSongFilter({ songs: tracks, label: '已下载' });
  // 长列表渐进渲染(2026-12 真机实测:600+ 行的列表切页会有 2~3 个 ~100ms 长任务)。
  // 主列表与专辑详情各一份;专辑的歌单可能几百首,同样适用。
  const list = useProgressiveList(filter.filtered);
  const albumList = useProgressiveList(openAlbum?.songs || EMPTY_SONGS);
  const filteredAlbums = useMemo(
    () => (filter.active ? groupByAlbum(filter.filtered) : albums),
    [filter.active, filter.filtered, albums],
  );
  // 还没追加过增量页时,「是否还有」以第一页响应为准;追加过后以最后一页为准。
  // 注意用游标判断"是否追加过",不用 extraTracks.length —— 用户把增量页的歌全删光后,
  // 列表长度为 0 但仍应听最后一页的 has_more,否则会退回第一页的旧值。
  const hasMore = extraOffsetRef.current > 0 ? extraHasMore : !!data?.has_more;

  // 刷新:第一页重新拉,增量页清空(重新扫描后回到第一页是可接受的)。
  const refresh = () => {
    extraOffsetRef.current = 0;
    setExtraTracks([]);
    setExtraHasMore(false);
    setOpenAlbum(null);
    qc.invalidateQueries(['local-music-page']);
  };

  const loadMore = async () => {
    if (loadingMore) return;
    const offset = baseTracks.length + extraOffsetRef.current;
    setLoadingMore(true);
    try {
      const page = await getLocalMusic({ offset, limit: PAGE_SIZE });
      const next = page?.tracks || [];
      extraOffsetRef.current += next.length;
      setExtraTracks((prev) => [...prev, ...next]);
      setExtraHasMore(!!page?.has_more);
    } catch (err) {
      feedback.error(`加载更多失败:${err?.response?.data?.error || err?.message || '请稍后重试'}`);
    } finally {
      setLoadingMore(false);
    }
  };

  // 删除是不可撤销的服务器文件操作:先确认,失败要看得见,并做乐观回滚。
  const handleDelete = async (song) => {
    const ok = await feedback.confirm({
      title: '从服务器删除这首歌？',
      body: `「${song.name || '这首歌'}」的文件会从下载目录移除，无法恢复。`,
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteLocalMusic(song.id);
      qc.setQueryData(['local-music-page'], (prev) =>
        prev ? { ...prev, tracks: (prev.tracks || []).filter((t) => t.id !== song.id) } : prev);
      // 增量页也要同步移除,否则删掉第 2 页某首后它仍留在合并列表里。
      setExtraTracks((prev) => prev.filter((t) => t.id !== song.id));
      setOpenAlbum((a) => (a ? { ...a, songs: a.songs.filter((t) => t.id !== song.id) } : a));
      feedback.success('已从服务器删除');
    } catch (err) {
      feedback.error(`删除失败:${err?.response?.data?.error || err?.message || '请稍后重试'}`);
    }
  };

  const onFile = async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    setUploading(true);
    try {
      await uploadLocalMusic(f);
      refresh();
      feedback.success('上传完成');
    } catch (err) {
      feedback.error(`上传失败:${err?.response?.data?.error || err.message || '未知错误'}`);
    } finally {
      setUploading(false);
    }
  };

  if (primaryLoading) {
    return <LoadingState title="读取已下载列表" detail="正在扫描服务器下载目录、专辑和封面信息" rows={8} />;
  }

  // 专辑详情视图
  if (openAlbum) {
    const songs = openAlbum.songs;
    return (
      <div>
        <Button variant="ghost" size="sm" onClick={() => setOpenAlbum(null)} className="mb-4 -ml-2">
          <ChevronLeft size={16} aria-hidden="true" />
          返回专辑
        </Button>
        <DetailHeader
          cover={<div className="w-28 sm:w-32"><AlbumCover songs={songs} /></div>}
          eyebrow="专辑"
          title={openAlbum.name}
          meta={(
            <>
              {openAlbum.artist ? `${openAlbum.artist} · ` : ''}
              <span className="nums">{songs.length}</span> 首
            </>
          )}
          actions={(
            <Button variant="primary" onClick={() => songs.length && play(songs[0], songs)} disabled={!songs.length}>
              <Play size={16} fill="currentColor" aria-hidden="true" />
              播放全部
            </Button>
          )}
        />
        <SongListHeader />
        <div className="space-y-0.5">
          {albumList.visible.map((song, i) => (
            <SongRow
              key={songIdentityKey(song) || `${song.source}-${song.id}`}
              song={song}
              index={i}
              isPlaying={isPlaying(song)}
              onPlay={(s) => play(s, songs)}
              isPaused={isPaused}
              onTogglePlayback={togglePlay}
              onRemove={handleDelete}
              removeTitle="从服务器删除"
              removeHint="会移除磁盘上的文件"
            />
          ))}
          {albumList.hasMore && (
            <div ref={albumList.sentinelRef} className="h-px" aria-hidden="true" />
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <DetailHeader
        cover={<CoverMosaic items={tracks} icon={Download} iconSize={36} />}
        eyebrow="服务器音乐"
        title="已下载到服务器"
        meta={(
          // 分页后列表里只有已加载的部分,所以明确写「已加载」;库里还有更多时把总数摆出来,
          // 不能让用户把当前条数误当成曲库全量。
          hasMore ? (
            <>
              已加载 <span className="nums">{tracks.length}</span> / <span className="nums">{totalCount}</span> 首 ·{' '}
              <span className="nums">{albums.length}</span> 张专辑
            </>
          ) : (
            <>
              <span className="nums">{tracks.length}</span> 首 · <span className="nums">{albums.length}</span> 张专辑
            </>
          )
        )}
        actions={(
          <>
            {/* 分页后「播放全部」只能播已加载的那一页 —— 必须让按钮文案如实说明,
                不能让它看起来像"播整个已下载库"(否则用户以为 600 首在队列里,
                实际只有 100 首,播到一半就停)。
                有筛选时队列必须是**筛选结果**，文案也跟着说清「筛选出的 N 首」。 */}
            <Button
              variant="primary"
              onClick={() => filter.filtered.length && play(filter.filtered[0], filter.filtered)}
              disabled={!filter.filtered.length}
              title={filter.active
                ? `播放筛选出的 ${filter.filtered.length} 首`
                : (hasMore
                  ? `先播放已加载的 ${tracks.length} 首，点「加载更多」可继续往后取`
                  : `播放全部 ${tracks.length} 首`)}
            >
              <Play size={16} fill="currentColor" aria-hidden="true" />
              {filter.active
                ? `播放筛选（${filter.filtered.length} 首）`
                : (hasMore ? `播放已加载（${tracks.length} 首）` : '播放全部')}
            </Button>
            <Button
              variant="outline"
              onClick={() => fileRef.current && fileRef.current.click()}
              loading={uploading}
              disabled={uploading}
            >
              {!uploading && <Upload size={16} aria-hidden="true" />}
              {uploading ? '上传中' : '上传'}
            </Button>
            <Button
              variant="ghost"
              iconOnly
              onClick={refresh}
              disabled={isFetching}
              aria-label="重新扫描下载目录"
              title="重新扫描"
            >
              <RotateCw size={16} className={isFetching ? 'animate-spin' : ''} />
            </Button>
          </>
        )}
      />

      <input
        ref={fileRef}
        type="file"
        accept=".mp3,.flac,.m4a,.aac,.ogg,.wav,.wma"
        className="hidden"
        onChange={onFile}
      />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <Segmented
          value={view}
          onChange={setView}
          options={[{ value: 'songs', label: '歌曲' }, { value: 'albums', label: '专辑' }]}
          size="sm"
          label="视图切换"
        />
        <p className="type-micro text-muted-foreground">
          下载目录:<span className="nums">{data?.download_dir || '—'}</span>
          {data && !data.exists && <span className="ml-1 text-warning">(目录不存在)</span>}
        </p>
      </div>

      {data?.refreshing && (
        <StatusLine tone="neutral" loading className="mb-3">正在后台扫描已下载文件,先显示已有结果</StatusLine>
      )}

      {tracks.length === 0 && (
        <EmptyState
          icon={Download}
          title="服务器上还没有歌"
          description="在「找歌」里把歌存到服务器，或在这里直接上传音频文件。"
          action={(
            <Button variant="primary" onClick={() => { pushRouteEntry('download'); }}>
              去找歌
            </Button>
          )}
        />
      )}

      {view === 'songs' && tracks.length > 0 && filter.active && filter.filtered.length === 0 && (
        <EmptyState
          icon={Search}
          title={`「${filter.query}」没有匹配的已下载歌曲`}
          description={`当前已加载 ${filter.total} 首，换个词试试，或清除筛选看全部。`}
          action={<Button variant="secondary" onClick={filter.reset}>清除筛选</Button>}
        />
      )}

      {view === 'songs' && filter.filtered.length > 0 && (
        <>
          <SongListHeader />
          <div className="space-y-0.5">
            {list.visible.map((song, i) => (
              <SongRow
                key={trackKey(song)}
                song={song}
                index={i}
                isPlaying={isPlaying(song)}
                // 队列必须是过滤后的列表（否则播到没显示的歌）。
                onPlay={(s) => play(s, filter.filtered)}
                isPaused={isPaused}
                onTogglePlayback={togglePlay}
                onRemove={handleDelete}
                removeTitle="从服务器删除"
                removeHint="会移除磁盘上的文件"
              />
            ))}
            {list.hasMore && (
              <div ref={list.sentinelRef} className="h-px" aria-hidden="true" />
            )}
          </div>
        </>
      )}

      {/* 「加载更多」两个视图共用一个入口:专辑视图按已加载曲目聚合,补页后专辑会跟着变多。 */}

      {view === 'albums' && tracks.length > 0 && filteredAlbums.length === 0 && (
        <EmptyState
          icon={Search}
          title={`「${filter.query}」没有匹配的专辑`}
          description="按专辑名/歌手/歌名都能筛，换个词试试。"
          action={<Button variant="secondary" onClick={filter.reset}>清除筛选</Button>}
        />
      )}

      {view === 'albums' && filteredAlbums.length > 0 && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {filteredAlbums.map((al) => (
            <div
              key={al.key}
              className="group rounded-lg border border-transparent p-1.5 transition-colors duration-base hover:border-border hover:bg-secondary/60"
            >
              <div className="relative">
                <AlbumCover songs={al.songs} />
                <button
                  type="button"
                  onClick={() => al.songs.length && play(al.songs[0], al.songs)}
                  aria-label={`播放专辑「${al.name}」`}
                  title="播放这张专辑"
                  className={cn(
                    // ★ 2026-11 手机端可达性修复：原来只有 `opacity-0 group-hover:opacity-100`，
                    // 而**触屏没有 hover** —— 手机上这个播放按钮等于永远看不见，
                    // 用户只能点专辑名进详情再播，多两步。
                    // 现在手机档常显（opacity-100），仅桌面靠悬停淡入，保持原有观感。
                    'absolute bottom-2 right-2 flex h-10 w-10 items-center justify-center rounded-full',
                    'bg-primary text-primary-foreground shadow-lg transition-opacity duration-base',
                    'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100',
                    'hover:brightness-110',
                  )}
                >
                  <Play size={18} fill="currentColor" aria-hidden="true" />
                </button>
              </div>
              <button
                type="button"
                onClick={() => setOpenAlbum(al)}
                className="mt-1.5 block w-full text-left"
                title={`打开专辑「${al.name}」`}
              >
                <p className="truncate type-caption font-semibold text-foreground">{al.name}</p>
                <p className="truncate type-micro text-muted-foreground">
                  {al.artist || ''} · <span className="nums">{al.songs.length}</span> 首
                </p>
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 「加载更多」两个视图共用一个入口:专辑视图按已加载曲目聚合,补页后专辑会跟着变多。 */}
      {tracks.length > 0 && hasMore && (
        <div className="mt-4 flex flex-col items-center gap-1.5">
          <Button variant="outline" onClick={loadMore} loading={loadingMore} disabled={loadingMore}>
            加载更多
          </Button>
          <p className="type-micro text-muted-foreground">
            已加载 <span className="nums">{tracks.length}</span> 首，还有 <span className="nums">{Math.max(0, totalCount - tracks.length)}</span> 首
          </p>
        </div>
      )}
    </div>
  );
}