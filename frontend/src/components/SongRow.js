import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  Ellipsis,
  HardDriveDownload,
  Heart,
  ListPlus,
  Music,
  Pause,
  Play,
  RotateCw,
  Trash2,
} from 'lucide-react';
import {
  saveToServer,
  serverSaveSucceeded,
  coverProxyUrl,
  getFavoriteStatus,
  toggleFavorite,
  inspectQuality,
} from '../services/musicdl';
import { cacheSong, canCacheSong, isSongCached, offlineSongKey, OFFLINE_AUDIO_CHANGED } from '../services/offlineAudio';
import {
  favoriteChangeSequence,
  favoriteStatusKey,
  onFavoriteChange as subscribeFavoriteChange,
  publishFavoriteChange,
  readFavoriteStatus,
} from '../services/favoriteStatus';
import { useCollections } from '../contexts/CollectionsContext';
import { useAuth } from '../contexts/AuthContext';
import { useServerDownloads } from '../contexts/ServerDownloadsContext';
import { favoriteNeedsServerSave } from '../contexts/playerAutoDownload';
import { useFeedback } from '../contexts/FeedbackContext';
import { useInViewport } from '../hooks/useInViewport';
import { sourceLabel, sourceShortLabel } from '../utils/sourceLabels';
import { normalizeSong } from '../utils/songFields';
import { songIdentityKey } from '../utils/songIdentity';
import { formatDuration, formatBytes } from '../utils/displayFormat';
import HighlightedLyricMatch from './HighlightedLyricMatch';
import { MenuPopover, MenuItem, MenuDivider } from '../ui/Menu';
import { useBackLayer } from '../contexts/backNavigation.js';
import { cn } from '../ui/cn';
import { resolveQuality, needsVip, vipHintText } from '../utils/quality';

const fmtSec = (sec) => (sec ? formatDuration(sec) : '—');

// 音质徽章的颜色只表达"有损/无损"这一个二元差异,
// 不再让 VIP、无损、来源全都抢同一块绿色(此前两枚同款绿片无法区分)。
// 推算逻辑(三路来源与优先级)已抽到 utils/quality.js 并带 Node 契约测试 ——
// 那里有「体积×8÷时长反推码率」这类容易写错且不易察觉的数值逻辑。
const BADGE_TONES = {
  lossless: 'bg-primary/15 text-primary',
  high: 'bg-success/15 text-success',
  plain: 'bg-muted text-muted-foreground',
  vip: 'bg-warning/15 text-warning',
  warn: 'bg-warning/15 text-warning',
  ok: 'bg-primary/15 text-primary',
  bad: 'bg-destructive/15 text-destructive-text',
  neutral: 'bg-muted text-muted-foreground',
  // 「原唱」专用: 实心绿。此前与「无损」共用 primary 淡蓝(bg-primary/15 text-primary),
  // 同排两枚蓝片分不出哪个表达"是不是原唱"(用户 2026-12 反馈, 要求换色)。
  // 实心 vs 旁边的半透明音质徽章, 层次一眼可分; 两档主题的 success-foreground
  // 都已按底色定义(浅色白字/深色深字), 不需要新 token。
  original: 'bg-success text-success-foreground',
};

const Badge = ({ tone = 'neutral', title, className = '', children }) => (
  <span
    title={title}
    className={cn('rounded-control px-1.5 py-0.5 type-micro font-semibold whitespace-nowrap', BADGE_TONES[tone], className)}
  >
    {children}
  </span>
);

// 从歌名/专辑名文本推断是否伴奏/无人声版本(平台无独立字段,只能靠命名标记)。
const instrumentalLabelOf = (song) => {
  const text = `${song?.name || ''} ${song?.album || ''}`;
  if (/[(（[【][^)）]】]*(instrumental|inst\.?|off\s*vocal|karaoke|カラオケ|伴奏)[^)）]】]*[)）]】]/i.test(text)) {
    return '伴奏';
  }
  if (/伴奏/.test(text) || /off\s*vocal/i.test(text)) return '伴奏';
  return null;
};

// 是否被平台标为「原唱」。
//
// 数据来源(都是**平台一手标注**, 不是猜的):
//   · 网易 originCoverType=1(官方文档: 0=未知/1=原唱/2=翻唱)
//   · 酷狗 isoriginal=1
//   · 酷我 originalsongtype=1
//   · 以上都没有时(QQ/咪咕/汽水), 后端按「歌名+歌手」严格反查网易补上
// 统一由后端写进 extra.is_original="1"。
//
// ★ 只标"原唱", 不标"翻唱": 各家的"非原唱"值里混着原唱本人的 Live/伴奏版本
// (实测「晴天 (Live) / 周杰伦」isoriginal=0), 标成翻唱就是错标。
const isOriginalSong = (song) => String(song?.extra?.is_original ?? '').trim() === '1';

const CoverThumb = ({ song, size = 44 }) => {
  const [failed, setFailed] = useState(false);
  const url = coverProxyUrl(song);
  const showImg = url && !failed;
  return (
    <div
      className="flex flex-shrink-0 items-center justify-center overflow-hidden rounded-control bg-muted"
      style={{ width: size, height: size }}
    >
      {showImg ? (
        <img
          src={url}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <Music size={Math.round(size * 0.45)} className="text-muted-foreground" aria-hidden="true" />
      )}
    </div>
  );
};

// 列表表头:列宽与行布局共用同一套 grid 定义,避免"表头/行/窄屏"三者错位。
// 末列必须容得下「收藏(36px) + 更多(36px)」两个按钮 —— 曾按 2.5rem 写,
// 结果两个按钮在窄列里互相挤压。这里给 5rem(80px),并让移动端同样留足。
//
// ⚠️ 这里**不设独立的"音质"列**。
// 音质不是每首歌都有的数据:搜索结果的 bitrate 是上游预览值,
// 而自建歌单存的是 songWritePayload(见 utils/songFields.js),它只写
// id/source/name/artist/album/cover/duration/extra —— 压根没有 bitrate/ext。
// 所以一旦做成独立列,自建歌单/最近播放这类页面就会整列渲染成 "—"(实测 462 首歌单全是破折号),
// 既占宽又制造视觉空洞。正确做法是让它以"行内徽章"出现:有就显示,没有就不占位。
// ★ 2026-11 手机端右列重排（尺寸对齐），三件事一起解决：
//
//  ① **溢出**：右列原为 5rem(80px)，而「更多」按钮 h-9 w-9(36px)，
//     与播放键 44px + gap 2px 合计 82px > 80px，两个按钮又都 flex-shrink-0
//     （门禁强制），于是列被撑破、内容压出边界 2px。
//     这是**算出来的溢出**（320/375/412/430 四种宽度下都溢出 2px），不是观感问题。
//
//  ② **触控下限**：项目规范（ux-redesign-plan.md）要求所有可点区域 ≥44px，
//     而「更多」在手机上只有 36px。现在手机档统一 44px。
//     代价是右列要多占 12px —— 用下面 ③ 的横向留白回收。
//
//  ③ **左边缘对不齐**：行内有 px-3(12px)，而页面容器已有 px-4(16px)，
//     于是列表里的封面起始于 28px，而页面主标题起始于 16px —— 差 12px，
//     同屏两种左边距，这正是"尺寸对不齐"最显眼的一处。
//     现在手机档收到 px-1(4px)：封面起点 20px，与标题 16px 只差 4px
//     （视觉上同属一列，不再像错位），同时：
//     · 歌名区反而更宽（375px 下 171 → 175px）；
//     · 选中/悬停的高亮底色两侧各留 4px，不会被屏幕边缘裁掉圆角
//       （px-0 虽然最"整齐"，但高亮块贴死边缘、圆角被切，观感更差）。
//     桌面档（lg:）保持 px-3 不变 —— 那里有表头需要与行同宽对齐。
//
// 最终手机右列 = 播放 44 + gap 2 + 更多 44 = 90px，列给 5.75rem(92px)，余 2px。
//
// ⚠️ 表头 SongListHeader 只在 lg+ 显示，所以手机档的 px-1 不会造成表头错位。
const ROW_GRID =
  'grid grid-cols-[minmax(0,1fr)_5.75rem] lg:grid-cols-[2rem_minmax(0,1.6fr)_minmax(6rem,0.8fr)_3.5rem_5rem] items-center gap-3 px-1 lg:px-3';

export const SongListHeader = ({ className = '' }) => (
  <div
    className={cn(
      'hidden lg:grid lg:grid-cols-[2rem_minmax(0,1.6fr)_minmax(6rem,0.8fr)_3.5rem_5rem]',
      'items-center gap-3 px-3 pb-1.5 type-micro font-semibold uppercase tracking-wider text-muted-foreground',
      className,
    )}
    aria-hidden="true"
  >
    <span className="text-right">#</span>
    <span>歌名 / 歌手</span>
    <span>专辑</span>
    <span className="text-right">时长</span>
    <span className="text-right">操作</span>
  </div>
);

// 行内图标按钮:统一尺寸/焦点/禁用态
const IconAction = ({ icon: Icon, label, onClick, disabled, active, danger, busy, className }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label={label}
    title={label}
    aria-busy={busy || undefined}
    className={cn(
      'flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-control',
      'transition-colors duration-base ease-standard',
      'disabled:cursor-not-allowed disabled:opacity-40',
      danger
        ? 'text-destructive-text hover:bg-destructive/10'
        : active
          ? 'bg-primary/10 text-primary hover:bg-primary/15'
          : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
      className,
    )}
  >
    <Icon size={18} fill={active ? 'currentColor' : 'none'} className={busy ? 'animate-pulse' : ''} aria-hidden="true" />
  </button>
);

/**
 * 歌曲行。
 *
 * 本轮改造重点("保存语义分层 + 失败不再静默"):
 *  · 「下载到服务器」= 长期存进 NAS 曲库;「缓存到本机」= 当前浏览器离线可听。
 *    两者此前是同一排并列图标,用户无法判断后果。现在:主位置只保留"保存"入口,
 *    两个目标收进菜单并明确写出后果;已保存状态用文字徽章(服务器 / 本机)表达,
 *    而不是只靠按钮变勾。
 *  · 下载/缓存/收藏/验活失败此前全部 `console.warn` 静默(界面只多一个"失败"小字)。
 *    现在全部经 feedback 给出可读原因。
 *  · 键盘用户此前无法触发"双击播放"这一主路径;现在整行可聚焦 + Enter/空格播放。
 */
const SongRow = ({
  song,
  index,
  isPlaying,
  isPaused = false,
  onPlay,
  onTogglePlayback,
  liveInfo,
  lyricQuery = '',
  onRemove,
  removeTitle = '从歌单移除',
  removeHint = '只从当前歌单移除',
  // 「移除」这一项本身就是取消收藏(「我喜欢」歌单页)。
  // 此时菜单里的「取消收藏」与它是同一个动作,必须只留一个 —— 见下方菜单注释。
  removeIsFavorite = false,
  onFavoriteChange,
}) => {
  const rowSong = useMemo(() => normalizeSong(song), [song]);
  const instrumentalLabel = instrumentalLabelOf(rowSong);
  const originalSong = isOriginalSong(rowSong);
  const { setAddTarget } = useCollections();
  const { user, offline } = useAuth();
  const { isDownloaded, downloadedCopy } = useServerDownloads();
  const feedback = useFeedback();
  const userId = user?.id || 0;
  const [dlState, setDlState] = useState('');
  const [cacheState, setCacheState] = useState('');
  const [favorited, setFavorited] = useState(false);
  const [favBusy, setFavBusy] = useState(false);
  const [inspectState, setInspectState] = useState('');
  const [manualLiveInfo, setManualLiveInfo] = useState(null);
  const [openMenu, setOpenMenu] = useState(false);
  const menuBtnRef = useRef(null);
  // 行是否已进入(或即将进入)视口。收藏 / 本机缓存这两个状态查询都按它加门闩:
  // 「已下载」页 600+ 首、最近播放 500 首,全量挂载时不该一次性打上千次查询。
  const [rowRef, inView] = useInViewport();

  const cacheable = canCacheSong(rowSong);
  const effectiveLiveInfo = manualLiveInfo || liveInfo;
  // 服务器副本记录(含磁盘 ext / size_bytes)。有了它,即使歌曲记录里没有 bitrate/ext
  // (自建歌单、最近播放就是这种情况),也能显示真实音质与大小。
  const serverCopy = downloadedCopy(rowSong);
  const q = resolveQuality(effectiveLiveInfo, serverCopy, rowSong);
  // 需要会员才能拿到完整音频(酷我等源对付费曲连取址请求都不发)。
  // 必须在手机上也能看见:此前 VIP 徽章是 `hidden lg:inline-flex`,手机端完全看不到,
  // 用户点了播放拿到 404 才知道放不出(2026-11-22 真实事故)。
  const vipOnly = needsVip(rowSong);
  // 手机端要显示来源短名（用户反馈：不点开就看不到来源）。
  const sourceShortName = sourceShortLabel(rowSong.source);
  const sizeLabel = formatBytes(
    effectiveLiveInfo?.sizeBytes || serverCopy?.size_bytes || rowSong.size,
  );
  const rowKey = songIdentityKey(rowSong);
  const downloadedToServer = isDownloaded(rowSong);
  // 「已存到服务器」= 播放会走 NAS 副本,在线源验活已无参考价值,菜单里不再给这一项。
  // dlState 是本地一次性下载的状态(存完后上下文未必立刻刷新),两者取或才不会漏。
  const hasServerSave = downloadedToServer || dlState === 'done';
  const albumTitle = rowSong.album || '—';
  const lyricMatch = rowSong.extra && typeof rowSong.extra === 'object' ? rowSong.extra.lyric_match : '';
  const isActivelyPlaying = isPlaying && !isPaused;
  const showPausedCoverPlayButton = isPlaying && isPaused;
  const CoverActionIcon = isActivelyPlaying ? Pause : Play;
  const coverActionLabel = isActivelyPlaying ? '暂停' : '播放';

  useEffect(() => {
    setDlState(downloadedToServer ? 'done' : '');
  }, [downloadedToServer, rowKey]);

  useEffect(() => {
    setInspectState('');
    setManualLiveInfo(null);
  }, [rowKey]);

  useEffect(() => {
    if (!cacheable) { setCacheState(''); return undefined; }
    // 视口门闩:没进过视口的行不查 IndexedDB。滚进来的那一刻 inView 变 true,
    // 本 effect 会重跑一次,徽章照旧能正确显示。
    if (!inView) return undefined;
    let cancelled = false;
    const key = offlineSongKey(rowSong, userId);
    const refresh = () => {
      isSongCached(rowSong, userId)
        .then((ok) => { if (!cancelled) setCacheState((s) => (s === 'saving' ? s : (ok ? 'done' : ''))); })
        .catch(() => { if (!cancelled) setCacheState((s) => (s === 'saving' ? s : '')); });
    };
    refresh();
    const onChanged = (event) => {
      const detail = event.detail || {};
      if (detail.userId !== String(userId)) return;
      if (detail.action === 'clear' || detail.key === key) refresh();
    };
    window.addEventListener(OFFLINE_AUDIO_CHANGED, onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(OFFLINE_AUDIO_CHANGED, onChanged);
    };
  }, [cacheable, inView, rowSong, userId]);

  // 收藏态:自己挂载时查一次(带视口门闩),之后由统一广播驱动。
  //
  // 为什么必须是"订阅"而不只是"自己查":同一首歌可能同时出现在当前页和播放条上,
  // 谁先切换收藏,另一边都必须立刻跟上。此前每行各自持有一份状态、谁也不通知谁,
  // 于是「取消收藏后这一行的心灭了,可歌单列表里那首歌还在」——用户报的正是这个。
  useEffect(() => {
    if (offline || !rowSong.id || !rowSong.source) { setFavorited(false); return undefined; }

    // 广播:任何入口(本行心形/菜单、播放条、歌单页「取消喜欢」)改了收藏,这里同步。
    const unsubscribe = subscribeFavoriteChange((detail) => {
      const mine = favoriteStatusKey(rowSong, userId);
      if (mine == null || detail.userId !== String(userId)) return;
      if (favoriteStatusKey(detail.song, userId) !== mine) return;
      setFavorited(!!detail.favorited);
    });

    const cached = readFavoriteStatus(rowSong, userId);
    if (cached != null) { setFavorited(cached); return unsubscribe; }
    // 视口门闩:合批接口 offer 到 /music/favorites/status_batch,进视口才问。
    // 命中本地缓存的行(上面刚 return)不需要等 inView,收藏态本来就是对的。
    if (!inView) return unsubscribe;
    let cancelled = false;
    // 发请求前记下变更序号:若用户在响应回来之前亲手切换过收藏,
    // 这次响应就是陈旧结论,必须丢弃 —— 否则会把刚点灭的心又点亮回去。
    const seqAtRequest = favoriteChangeSequence(rowSong, userId);
    getFavoriteStatus(rowSong)
      .then((ok) => {
        if (cancelled || favoriteChangeSequence(rowSong, userId) !== seqAtRequest) return;
        publishFavoriteChange({ song: rowSong, userId, favorited: ok });
        setFavorited(ok);
      })
      .catch(() => { if (!cancelled) setFavorited(false); });
    return () => { cancelled = true; unsubscribe(); };
  }, [inView, offline, rowSong, userId]);

  const closeMenu = () => setOpenMenu(false);

  // 安卓返回键 / 浏览器后退:先收这一行的「更多操作」菜单。
  // 长列表里同时只可能有一行开着菜单,但每行都注册也无妨 ——
  // 返回栈按 id/顺序处理,没开的那行 active=false 不会入栈。
  useBackLayer({
    active: openMenu,
    name: 'song-row-menu',
    onBack: () => { setOpenMenu(false); },
  });

  const handleDownload = async (e) => {
    e?.stopPropagation?.();
    if (offline || dlState === 'saving' || dlState === 'done') return;
    setDlState('saving');
    try {
      const r = await saveToServer(rowSong);
      if (serverSaveSucceeded(r)) {
        setDlState('done');
        feedback.success(`已存到服务器:${rowSong.name || '这首歌'}`);
      } else {
        setDlState('fail');
        feedback.error(`存到服务器失败:${rowSong.name || '这首歌'}(上游未返回成功)`);
      }
    } catch (err) {
      setDlState('fail');
      feedback.error(`存到服务器失败:${err?.response?.data?.error || err?.message || '网络或上游返回异常'}`);
    }
  };

  const handleInspect = async (e) => {
    e?.stopPropagation?.();
    if (offline || inspectState === 'checking') return;
    setInspectState('checking');
    try {
      const r = await inspectQuality(rowSong);
      if (r && r.valid) {
        const brNum = Number(r.bitrate_num || r.bitrateNum) || parseInt(String(r.bitrate || '').replace(/[^0-9]/g, ''), 10) || 0;
        const sizeBytes = Number(r.size_bytes || r.sizeBytes) || 0;
        setManualLiveInfo({
          state: 'ok', size: r.size, sizeBytes, bitrate: r.bitrate, bitrateNum: brNum, cached: !!r.cached,
        });
        setInspectState('ok');
      } else {
        setManualLiveInfo({ state: 'dead' });
        setInspectState('fail');
        feedback.warning(`${rowSong.name || '这首歌'}当前不可播放(版权受限或上游失效)`);
      }
    } catch (err) {
      setManualLiveInfo({ state: 'dead' });
      setInspectState('fail');
      feedback.error(`验活失败:${err?.response?.data?.error || err?.message || '无法连接到上游'}`);
    }
  };

  const handleCache = async (e) => {
    e?.stopPropagation?.();
    if (offline || !cacheable || cacheState === 'saving' || cacheState === 'done') return;
    setCacheState('saving');
    try {
      await cacheSong(rowSong, { userId });
      setCacheState('done');
      feedback.success(`已缓存到本机:${rowSong.name || '这首歌'}`);
    } catch (err) {
      setCacheState('fail');
      feedback.error(`缓存到本机失败:${err?.message || '浏览器存储空间不足或被拒绝'}`);
    }
  };

  const handleFavorite = async (e) => {
    e?.stopPropagation?.();
    if (offline || favBusy || !rowSong.id || !rowSong.source) return;
    const prev = favorited;
    const optimistic = !prev;
    setFavBusy(true);
    setFavorited(optimistic);
    // 乐观:先广播「我把它改了」,让所在页面的列表与播放条立刻跟上。
    // 只有广播出去,「我喜欢」页才能在取消收藏的瞬间把这首歌从列表里摘掉 ——
    // 这正是用户报的「取消收藏后页面没有立刻刷新」。
    publishFavoriteChange({ song: rowSong, userId, favorited: optimistic });
    onFavoriteChange?.(rowSong, optimistic);
    try {
      const next = await toggleFavorite(rowSong);
      setFavorited(next);
      publishFavoriteChange({ song: rowSong, userId, favorited: next });
      onFavoriteChange?.(rowSong, next);
      // 收藏即静默存到服务器(与"加歌单即下载"一致);失败只在控制台留痕,
      // 因为用户主动作是"收藏",不该被下载失败打断。
      // 但服务器上已有的副本不再重下 —— 2026-12-12 实测:收藏一首正在播放、
      // 已命中 server-copy 的歌会重拉 18MB、耗时 22.9 秒。
      if (next && rowSong.source !== 'local' && favoriteNeedsServerSave(rowSong, downloadedCopy)) {
        saveToServer(rowSong)
          .then((r) => { if (serverSaveSucceeded(r)) setDlState('done'); })
          .catch(() => {});
      }
    } catch (err) {
      setFavorited(prev);
      // 回滚也要广播,否则列表已经按乐观结果摘掉了歌,却永远不还回去。
      publishFavoriteChange({ song: rowSong, userId, favorited: prev });
      onFavoriteChange?.(rowSong, prev);
      feedback.error(`收藏失败:${err?.response?.data?.error || err?.message || '请稍后重试'}`);
    } finally {
      setFavBusy(false);
    }
  };

  const handleAddToPlaylist = (e) => {
    e?.stopPropagation?.();
    if (offline) return;
    closeMenu();
    setAddTarget(rowSong);
  };

  const runMenuAction = (fn) => (e) => {
    e?.stopPropagation?.();
    closeMenu();
    fn(e);
  };

  const isCoarse = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches;

  const handleRowClick = () => {
    if (isCoarse) onPlay(rowSong);
  };
  const handleRowDouble = () => {
    if (!isCoarse) onPlay(rowSong);
  };
  const handleRowKeyDown = (event) => {
    // 键盘用户此前无法触发播放(整行是 div + onClick)。
    //
    // 必须排除事件来自行内按钮:整行是 onKeyDown 容器,而收藏/更多/封面按钮是它的
    // 子元素。若不加这条判断,在「收藏」上按 Enter 会既切换收藏、又触发播放;
    // 按空格则会被这里的 preventDefault 吃掉,导致按钮「按了没反应但开始播放」。
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onPlay(rowSong);
    }
  };
  const handleCoverAction = (e) => {
    e.stopPropagation();
    if (isPlaying && onTogglePlayback) { onTogglePlayback(); return; }
    onPlay(rowSong);
  };

  const savedBadges = [];
  if (cacheState === 'done') savedBadges.push('本机');
  if (dlState === 'done') savedBadges.push('服务器');

  return (
    <div
      ref={rowRef}
      onClick={handleRowClick}
      onDoubleClick={handleRowDouble}
      onKeyDown={handleRowKeyDown}
      tabIndex={0}
      role="button"
      aria-label={`${rowSong.name || '未知歌曲'}${rowSong.artist ? ` - ${rowSong.artist}` : ''}${isActivelyPlaying ? '(正在播放)' : ''}`}
      aria-current={isActivelyPlaying || undefined}
      className={cn(
        ROW_GRID,
        'group rounded-md py-1.5 transition-colors duration-base ease-standard',
        'cursor-pointer select-none',
        'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[hsl(var(--ring))]',
        isPlaying ? 'bg-secondary' : 'hover:bg-secondary/60',
      )}
    >
      {/* 序号 */}
      <div className={cn('hidden h-8 items-center justify-end type-caption nums lg:flex', isPlaying ? 'text-primary' : 'text-muted-foreground')}>
        {isActivelyPlaying ? (
          <span className="song-row-equalizer h-4 scale-[0.7]" aria-hidden="true">
            <span /><span /><span /><span />
          </span>
        ) : index + 1}
      </div>

      {/* 封面 + 标题/艺人/徽章 */}
      <div className="flex min-w-0 items-center gap-3">
        <div className="song-row-cover-action relative flex-shrink-0">
          <CoverThumb song={rowSong} />
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleCoverAction}
            aria-label={coverActionLabel}
            title={coverActionLabel}
            className={cn(
              'absolute inset-0 z-base hidden items-center justify-center rounded-control overlay text-primary lg:flex',
              'transition-opacity duration-base ease-standard',
              showPausedCoverPlayButton ? 'opacity-100' : 'opacity-0 hover:opacity-100 focus:opacity-100',
            )}
          >
            <CoverActionIcon size={18} fill="currentColor" aria-hidden="true" />
          </button>
        </div>

        <div className="min-w-0 flex-1">
          <p className={cn('truncate type-body font-medium', isPlaying ? 'text-primary' : 'text-foreground')}>
            {rowSong.name || '未知歌曲'}
          </p>
          {/* 徽章区:手机只保留"影响决策"的三类 —— 音质 / 已存到哪里 / 失败。
              其余(VIP、伴奏、已验、来源、体积)在 375px 下会把信息区挤成 3~4 行,
              导致每行高度翻倍、列表显得又稀又乱,所以只在 lg+ 显示。 */}
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 type-caption text-muted-foreground">
            <span className="max-w-[12rem] truncate">{rowSong.artist || '未知歌手'}</span>
            {/* VIP 徽章不再限定 lg+:它解释的是"这条点了为什么放不出",属于决策信息,
                必须手机上也可见(见上方 vipOnly 的注释)。其余展示型徽章仍只在 lg+ 显示,
                避免 375px 下把信息区挤成三四行。 */}
            {vipOnly && (
              <Badge tone="vip" title={vipHintText}>VIP</Badge>
            )}
            {/* 「原唱」徽章: 手机上也要显示。
                理由同 VIP —— 它回答的是"这一条是不是我要的那首歌", 是**决策信息**:
                同名的伴奏/翻唱/DJ版在列表里紧挨着, 不标就只能点进去听才发现不是原版。
                数据来自平台一手标注(见 isOriginalSong 的注释), 反查补的也算, 都已严格校过。
                放在音质徽章之前: "是不是原唱"比"多大码率"更靠前影响选择。 */}
            {originalSong && (
              <Badge tone="original" title="平台标注为原唱（非翻唱 / 非伴奏）">原唱</Badge>
            )}
            {q && <Badge tone={q.tone} title={q.title}>{q.label}</Badge>}
            {instrumentalLabel && <Badge tone="warn" className="hidden lg:inline-flex">{instrumentalLabel}</Badge>}
            {inspectState === 'checking' && <Badge tone="neutral">验证中</Badge>}
            {inspectState === 'ok' && <Badge tone="ok" className="hidden lg:inline-flex">已验</Badge>}
            {inspectState === 'fail' && <Badge tone="bad">不可播</Badge>}
            {savedBadges.map((label) => (
              <Badge key={label} tone="ok">{label}</Badge>
            ))}
            {(cacheState === 'fail' || dlState === 'fail') && (
              <Badge tone="bad" title="上次操作失败，点行内按钮或菜单可重试">失败</Badge>
            )}
            {/* 来源:手机上也必须可见(用户反馈「手机版不点开搜索结果就无法看到来源」)。
                它属于**决策信息** —— 同一首歌各源的可播性/音质差别很大,不知道来源
                就无从判断该点哪一条。
                为了不在 375px 下把行撑高,手机上只显示短名(QQ / 网易 / 酷我…),
                副标题式的全称仍只在 lg+ 出现。短名映射见 SOURCE_SHORT_LABELS。 */}
            {sourceShortName && (
              <span
                className="inline-flex max-w-[6rem] items-center truncate type-micro text-muted-foreground/80 lg:hidden"
                title={sourceLabel(rowSong.source)}
              >
                {sourceShortName}
              </span>
            )}
            <span className="hidden lg:inline type-micro text-muted-foreground/80">{sourceLabel(rowSong.source)}</span>
            {sizeLabel && <span className="hidden lg:inline type-micro nums">{sizeLabel}</span>}
          </div>
          {lyricMatch && (
            <p className="mt-1 flex min-w-0 items-center gap-1.5 type-micro">
              <span className="flex-shrink-0 rounded-control bg-primary/10 px-1.5 py-0.5 font-semibold text-primary">歌词命中</span>
              <span className="truncate text-foreground/90">
                <HighlightedLyricMatch text={lyricMatch} query={lyricQuery} />
              </span>
            </p>
          )}
        </div>
      </div>

      {/* 专辑列(桌面) */}
      <div className="hidden lg:block min-w-0 truncate type-caption text-muted-foreground">
        {albumTitle}
      </div>

      {/* 时长列(桌面) */}
      <div className="hidden lg:block text-right type-caption tabular-nums text-muted-foreground nums">
        {fmtSec(rowSong.duration)}
      </div>

      {/* 主按钮:移动端播放 / 桌面端收藏 */}
      <div className="flex items-center justify-end gap-0.5">
        <IconAction
          icon={Heart}
          label={offline ? '离线状态无法收藏' : favorited ? '取消收藏' : '收藏'}
          onClick={handleFavorite}
          disabled={offline || favBusy}
          active={favorited}
          busy={favBusy}
          className="hidden lg:flex"
        />
        <button
          type="button"
          onClick={handleCoverAction}
          aria-label={coverActionLabel}
          title={coverActionLabel}
          className="flex flex-shrink-0 h-11 w-11 items-center justify-center rounded-control bg-primary text-primary-foreground shadow-sm transition-[filter] duration-base hover:brightness-110 lg:hidden"
        >
          <CoverActionIcon size={18} fill="currentColor" aria-hidden="true" />
        </button>

        {/* 更多:把"验活 / 缓存到本机 / 看歌词 / 移除"收进菜单,
            让主行只留"播放 + 收藏"两个主动作。 */}
        <button
          ref={menuBtnRef}
          type="button"
          onClick={(e) => { e.stopPropagation(); setOpenMenu((v) => !v); }}
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={openMenu}
          className={cn(
            // 手机 44px 触控档、桌面回到 36px（桌面是鼠标，不需要触控余量）：
            // 之前统一 h-9 w-9 让手机上的「更多」只有 36px，低于项目 44px 下限。
            'flex flex-shrink-0 h-11 w-11 items-center justify-center rounded-control transition-colors duration-base lg:h-9 lg:w-9',
            openMenu ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
          )}
        >
          <Ellipsis size={18} aria-hidden="true" />
        </button>
      </div>

      {/* 菜单按「对这首歌做什么」分组,组内才是同类项:
          ① 用它(播放 / 加入歌单)
          ② 留下它(收藏 / 存到服务器 / 缓存到本机)
          ③ 检查它(验音质/可播 —— 已存到服务器时整组隐藏:播放走 NAS 副本,验活没意义)
          ④ 移除(危险操作,永远最后)
          此前的顺序是「播放/验活 → 存服务器/缓存本机/收藏/加歌单/看词 → 移除」,
          保存类和内容类交错;而「我喜欢」页里「取消收藏」与「取消喜欢」还同时出现
          (两者都是取消收藏,一个走收藏接口、一个走歌单移除接口),看着就是重复项。
          「查看歌词」弹窗(只显示 LRC 原文)已整体移除 —— 用户判定为鸡肋;
          播放页/播放条的滚动歌词是另一套实现,不受影响。 */}
      <MenuPopover anchorRef={menuBtnRef} open={openMenu} onClose={closeMenu} width="w-64">
        <MenuItem icon={Play} label="播放" hint="立即播放这首歌" onClick={runMenuAction(() => onPlay(rowSong))} />
        <MenuItem icon={ListPlus} label="加入歌单" hint="组织到自建歌单" onClick={runMenuAction(handleAddToPlaylist)} disabled={offline} />
        <MenuDivider />
        {/* 「我喜欢」页的移除项本身就是取消收藏,这里不再重复一项。 */}
        {!removeIsFavorite && (
          <MenuItem
            icon={Heart}
            label={favorited ? '取消收藏' : '收藏到「我喜欢」'}
            hint={favorited ? '从我喜欢里移除' : '同时会静默存到服务器'}
            onClick={runMenuAction(handleFavorite)}
            disabled={offline || favBusy}
            busy={favBusy}
          />
        )}
        <MenuItem
          icon={dlState === 'done' ? Check : dlState === 'fail' ? RotateCw : Download}
          label={dlState === 'done' ? '已存到服务器' : dlState === 'fail' ? '重试存到服务器' : '存到服务器'}
          hint="长期保存进 NAS 曲库，任何设备可听"
          onClick={runMenuAction(handleDownload)}
          disabled={offline || dlState === 'saving' || dlState === 'done'}
          busy={dlState === 'saving'}
          danger={dlState === 'fail'}
        />
        {cacheable && (
          <MenuItem
            icon={cacheState === 'done' ? Check : cacheState === 'fail' ? RotateCw : HardDriveDownload}
            label={cacheState === 'done' ? '已缓存到本机' : cacheState === 'fail' ? '重试缓存到本机' : '缓存到本机'}
            hint="存进当前浏览器，可离线听"
            onClick={runMenuAction(handleCache)}
            disabled={offline || cacheState === 'saving' || cacheState === 'done'}
            busy={cacheState === 'saving'}
            danger={cacheState === 'fail'}
          />
        )}
        {/* 已存到服务器就没什么可验的:播放走 NAS 副本,在线可用性与用户无关。 */}
        {!hasServerSave && (
          <>
            <MenuDivider />
            <MenuItem
              icon={inspectState === 'ok' ? Check : RotateCw}
              label={inspectState === 'ok' ? '重新验音质/可播' : inspectState === 'fail' ? '重试验音质/可播' : '验音质/可播'}
              hint="只检查当前这一首"
              onClick={runMenuAction(handleInspect)}
              disabled={offline || inspectState === 'checking'}
              busy={inspectState === 'checking'}
              danger={inspectState === 'fail'}
            />
          </>
        )}
        {onRemove && (
          <>
            <MenuDivider />
            <MenuItem
              icon={Trash2}
              label={removeTitle}
              hint={removeHint}
              onClick={runMenuAction(() => onRemove(rowSong))}
              danger
            />
          </>
        )}
      </MenuPopover>
    </div>
  );
};

/**
 * 自定义比较:memo 要挡住的是"父级因无关状态变化而重渲染",不是"这行真的该更新"。
 *
 * 逐个比而不是浅比,是因为调用处普遍写 `onPlay={(s) => onPlay(s, songs)}` ——
 * 箭头函数每次渲染都是新引用,浅比会让 memo 永远失效、等于没加。
 * 这里刻意**不比较** onPlay/onRemove 这些回调:它们只在被点击时
 * 才调用,而闭包里捕获的 songs 列表与 song 本体是同一份(见各调用处),所以
 * 沿用上一次的引用不会读到陈旧数据。onTogglePlayback 则要比较 —— 它被
 * 键盘 Enter 路径同步调用,且上层确实会因播放态切换而换实现。
 *
 * song/isPlaying/isPaused 用身份比较:它们是这一个列表项唯一真正的渲染输入。
 */
const sameRowProps = (prev, next) => (
  prev.song === next.song
  && prev.index === next.index
  && prev.isPlaying === next.isPlaying
  && prev.isPaused === next.isPaused
  && prev.liveInfo === next.liveInfo
  && prev.lyricQuery === next.lyricQuery
  && prev.removeTitle === next.removeTitle
  && prev.removeHint === next.removeHint
  && prev.removeIsFavorite === next.removeIsFavorite
  && prev.onTogglePlayback === next.onTogglePlayback
  && prev.onFavoriteChange === next.onFavoriteChange
);

export default memo(SongRow, sameRowProps);
