import { createContext, useContext, useRef, useState, useCallback, useEffect, useMemo } from 'react';
import { SkipBack, SkipForward, Play, Pause, ListMusic, ChevronDown, Heart, Captions, Eye, Lock, Settings } from 'lucide-react';
import {
  desktopLyricsProgressMessage,
  desktopLyricsTrackMessage,
} from './playerDesktopLyrics';
import SleepTimerControl from '../components/SleepTimerControl';
import VolumeControl from '../components/VolumeControl';
import { getStreamUrl, getPlaybackSegmentUrl, coverProxyUrl, getLyric, getFavoriteStatus, toggleFavorite, saveToServer, serverSaveSucceeded, recordPlayHistory, reportPlaybackDiagnostic, switchSource as switchSongSource, getMe, probePlaybackAvailability } from '../services/musicdl';
import { deleteCachedSong, getPlayableCachedSong, touchCachedSong } from '../services/offlineAudio';
import { useAuth } from './AuthContext';
import { sourceLabel } from '../utils/sourceLabels';
import { songIdentityKey } from '../utils/songIdentity';
import { normalizeSong } from '../utils/songFields';
import { ensurePlaybackSession } from './playerAuth.js';
import { isCurrentAudioEvent, nextPlaybackMode, pickNextSong } from './playerQueue.js';
import { useServerDownloads } from './ServerDownloadsContext';
import {
  createSleepTimer,
  getSleepTimerRemainingMs,
  loadStopAfterTrackPreference,
  saveStopAfterTrackPreference,
  shouldStopAtTrackEnd,
} from './playerSleepTimer.js';
import { autoDownloadOnPlayPlan, favoriteNeedsServerSave, retainAutoDownloadAttempt } from './playerAutoDownload.js';
import { attachDesktopShellBridge, attachLyricsCommandBridge, isDesktopShell, pushLyricsState } from '../platform/desktopShell.js';
import {
  attachLyricsSettingsBridge,
  getLyricsSettings,
  updateLyricsSettings,
} from '../platform/desktopShell.js';
import { fadeAudioVolume, shouldResumePlayback } from './playerVolumeFade.js';
import {
  beginPlaybackTransition,
  buildPlaybackDiagnostic,
  replaceAudioSource,
  resolveCurrentPlaybackSong,
  shouldKeepMediaSourceAfterStartFailure,
} from './playerPlayback.js';
import {
  createPreparedAudio,
  preparedAudioForTransition,
} from './playerPrefetch.js';
import {
  resumeUnexpectedBackgroundPause,
  shouldDeferPausedStateToEndedHandler,
  shouldRecoverUnexpectedBackgroundPause,
} from './playerPauseRecovery.js';
import {
  ContinuousMediaSourcePlayback,
  describePipelineFailureNotice,
  supportsContinuousMediaSource,
} from './playerMediaSource.js';
import NativePlayerProvider from './NativePlayerProvider.js';
import { isNativeAndroidPlayback } from './nativePlayback.js';
import {
  armSeekTarget,
  beginScrub,
  createScrubState,
  endScrub,
  resetScrubState,
  shouldApplyProgressReport,
} from './playerScrub.js';
import { useBackLayer } from './backNavigation.js';
import { pushRouteEntry } from './routeHistory.js';
import {
  favoriteChangeSequence,
  onFavoriteChange,
  publishFavoriteChange,
  readFavoriteStatus,
} from '../services/favoriteStatus';
import { currentLyricIndexAt, hasUsableLyrics, parseLRC, stripPlaceholderLyrics } from './playerLyrics.mjs';
import { createStartupTimeline, markStartupStage } from './playerStartupTimeline.js';
import {
  LYRICS_PROGRESS_INTERVAL_MS,
  liveLyricsPosition,
  nextLyricsProgressDelay,
} from './playerLyricsClock.js';
import { karaokeFillPercent, lyricScrollBehavior, prefersReducedMotion, sheetExitDelay } from './playerSheetMotion.mjs';
import {
  STAGE_TONE_KEY,
  persistStagePref,
  readStageTone,
  safeStorage,
  stageToneNext,
} from './playerStage.mjs';
import { StageToneToggle } from '../components/PlayerStageChrome';
import {
  dragOffset, lockSwipeAxis, marqueeDurationSec, miniEnterKind, resolveSwipe,
} from './playerMiniSwipe.mjs';
import { chorusPercent, parseChorusRange } from './playerChorus.mjs';
import { resolveQuality } from '../utils/quality.js';
import { formatPlaybackTime } from '../utils/displayFormat';

const PlayerContext = createContext(null);

// 播放进度单独一个 Context(2026-11 拆分)。
//
// ★ 为什么要拆:进度由音频元素的 timeupdate 驱动,约 4Hz 更新,而它原先混在
//   PlayerContext 的 value 里 —— 那个 value 是渲染期内联对象,于是**每次进度变化
//   都会让所有 usePlayer() 消费者重渲染**。实测所有外部消费者(App/Download/
//   LocalMusic/MyPlaylist/PlaylistSongs/RecentlyPlayed/OfflineMusic)一个都不读
//   progress,只读 play/isPlaying/togglePlay —— 它们纯粹在白重渲染。
//
// 拆分口径:
//   · PlayerContext       —— 稳定的控制面(play/next/togglePlay/mode/volume/...),
//                             value 用 useMemo 包,只有这些值真变时才换引用;
//   · PlayerProgressContext —— 只有 cur/dur + 那几个 setter,给进度条与歌词订阅。
//                             读它就会按 4Hz 重渲染,所以**只允许真正需要逐帧的
//                             组件订阅**(目前仅 PlayerBar 自身)。
//
// ★ 别把 progress 塞回上面那个 Context:那等于把本次修复整个回退。
const PlayerProgressContext = createContext(null);

const songSourceText = (song) => (song?.source ? sourceLabel(song.source) : '');
const lyricCache = new Map();

const switchAttemptKey = (song) => {
  const s = normalizeSong(song);
  const title = (s.name || '').trim().toLowerCase();
  const artist = (s.artist || '').trim().toLowerCase();
  const duration = s.duration || 0;
  return title ? `${title}|${artist}|${duration}` : songIdentityKey(s);
};

// 播放模式:shuffle 随机 / order 顺序(放完停) / repeat 单曲循环 / loop 列表循环(放完从头)

// 音量持久化(纯前端展示偏好,localStorage 即可,无需后端)。
const VOLUME_KEY = 'melodex_volume';
const SEEK_REBUILD_DEBOUNCE_MS = 80;
// 是否启用「MSE 连续播放管线」(把多首歌拼进同一个 MediaSource 求无缝连播)。
//
// 2026-11 关闭,原因是它从根本上让进度条失效:
//   · MSE 的数据全靠 JS appendBuffer 喂,它自己不发起网络请求。拖到还没 append
//     的区间时,元素 seek 过去会永远停在 waiting —— 拿不到数据。
//   · 后端分块用 -reset_timestamps 1,每块 PTS 都从 0 起(实测确认);
//     配合浏览器对 sequence 模式的自动时间戳生成,缓冲区永远贴着 0 排,
//     拖到 90 秒属于越界赋值,浏览器直接夹回 0 => 用户看到"又从第一秒开始播"。
//
// 成熟自托管音乐项目的共同做法(源码级核对过):Navidrome / Jellyfin / Ampache
// 全是「一首歌一个普通音频元素 + 服务端 HTTP Range」,没有任何一个用多曲 MSE。
// Jellyfin 只在检测到 HLS 时才引入 hls.js。连 Spotify 的 web client 都不做
// gapless(Navidrome #745 以 not planned 关闭其 gapless 需求)。
// 注:注释里刻意不写音频标签字面量 —— playerQueue 契约测试按它统计元素数量。
//
// 所以默认走普通流:后端 /music/download 已完整支持 Range(本地副本走
// ServeContent,在线源走 writeProviderRange 回 Accept-Ranges + Content-Range),
// 浏览器与 ExoPlayer 都能原生 seek。
//
// 保留此开关便于回退/对照实验,但默认必须为 false —— 打开会让进度条失效。
const ENABLE_CONTINUOUS_MEDIA_SOURCE = false;
const loadVolume = () => {
  const v = parseFloat(localStorage.getItem(VOLUME_KEY));
  return isFinite(v) && v >= 0 && v <= 1 ? v : 1;
};

// 播放模式持久化(默认列表循环 loop)。
const MODE_KEY = 'melodex_play_mode';
const loadMode = () => {
  const m = localStorage.getItem(MODE_KEY);
  return ['order', 'loop', 'repeat', 'shuffle'].includes(m) ? m : 'loop';
};

// 播放进度记忆:按登录用户隔离存上次播放的歌/队列/进度(localStorage,本地恢复零延迟、
// 不打后端、按 user.id 区分)。浏览器禁 autoplay,故恢复时只加载+定位不自动播放。
const playbackKey = (userId) => `melodex_playback_${userId || 'anon'}`;

// 全局播放器:audio 元素与播放状态常驻 App 顶层,切换页面不中断。
// 支持播放队列(上/下一首)、进度、播放模式、MediaSession(锁屏/通知栏控制)。
const WebPlayerProvider = ({ children }) => {
  const [nowPlaying, setNowPlaying] = useState(null);
  const [notice, setNotice] = useState('');
  const [isPaused, setIsPaused] = useState(true);
  const [progress, setProgress] = useState({ cur: 0, dur: 0 });
  const [mode, setMode] = useState(loadMode);
  const [volume, setVolumeState] = useState(loadVolume);
  const [muted, setMuted] = useState(false);
  const [queue, setQueue] = useState([]); // 当前播放队列(state 副本,供队列面板渲染)
  const [cachedCover, setCachedCover] = useState({ url: '', mime: '' });
  const [sleepTimer, setSleepTimer] = useState(null);
  const [sleepRemainingMs, setSleepRemainingMs] = useState(0);
  const [sleepStopAfterTrack, setSleepStopAfterTrackState] = useState(loadStopAfterTrackPreference);
  const audioRef = useRef(null);
  const playbackPageIDRef = useRef('');
  // 启动到出声的计时(2026-12「手机启动好久才能播放」)。
  // 只读不改行为:各阶段在对应时机 mark 一次,诊断事件里以相对毫秒上报。
  // 见 playerStartupTimeline.js 与 docs/startup-latency-mobile.md。
  const startupTimelineRef = useRef(createStartupTimeline());
  const playbackBundleRef = useRef('');
  const playbackDeviceInfoRef = useRef('');
  const queueRef = useRef([]); // 当前播放队列(ref,供 next/prev 等回调读取免闭包陈旧)
  const triedRef = useRef(new Set()); // 本次已试过的死链,避免循环
  const switchTriedRef = useRef(new Set()); // 同一首歌只自动换源一次,避免坏源之间来回重试
  const modeRef = useRef(loadMode());
  const nowPlayingRef = useRef(null);
  const sleepTimerRef = useRef(null);
  // 到点判定入口。定时器 effect 里注册,音频 timeupdate 里也会调一次 ——
  // 后台标签页会把 setInterval 限流到每分钟(甚至冻结),而音频元素仍在播、
  // timeupdate 照常触发,是唯一稳定的"还在走"的心跳。
  // 注:这里不要写尖括号的 audio 标签字面量,playerQueue 契约测试按它统计元素数量。
  const sleepReconcileRef = useRef(null);
  const sleepStopAfterTrackRef = useRef(loadStopAfterTrackPreference());
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const playbackFadeCancelRef = useRef(null);
  const playbackIntentRef = useRef('');
  const pauseReasonRef = useRef('');
  useEffect(() => { modeRef.current = mode; localStorage.setItem(MODE_KEY, mode); }, [mode]);

  const { user, offline } = useAuth();
  const { downloadedCopy } = useServerDownloads();
  const userId = user?.id || 0;
  const resumeRef = useRef(null);   // 待恢复的进度秒数(audio 加载完成后 seek 到这里)
  const restoredRef = useRef(false); // 防重复恢复
  const coverObjectUrlRef = useRef('');
  const playSeqRef = useRef(0);
  const recordedPlaySeqRef = useRef('');
  const seekRestartMarkerRef = useRef('');
  const prefetchedPlaySeqRef = useRef('');
  const preparedNextRef = useRef(null);
  const prefetchControllerRef = useRef(null);
  const prefetchSeqRef = useRef(0);
  const seekRequestRef = useRef(0);
  const seekTimerRef = useRef(null);
  // 拖动进度条的仲裁状态(见 playerScrub.js):拖动中只认拇指,跳转后压住旧位置。
  // 这是「拖动进度条会回弹」的正面修复——此前 seek() 只写 React state,而音频
  // 真实位置还在原处,下一次 timeupdate 就把界面拽回去。
  const scrubRef = useRef(createScrubState());
  const recoveredUnexpectedPauseSeqRef = useRef('');
  // 桌面歌词推送用的「最新值」快照（2026-11-28 修「行首回弹」）。
  //
  // ★ 为什么用 ref 而不是直接读 state：推送是自调度的定时任务，
  //   effect 依赖被刻意收窄（见 PlayerBar 里那段注释）。闭包捕获 state 会
  //   在几分钟后永久停在启动那一刻的值，所以周期任务一律读 ref。
  //   这也是本项目在 timeupdate 心跳里已经在用的写法。
  const progressSnapshotRef = useRef({ cur: 0, dur: 0 });
  const pausedSnapshotRef = useRef(true);
  const continuousPlaybackRef = useRef(null);
  const continuousTrackChangeRef = useRef(() => {});
  const continuousBeforeTrackChangeRef = useRef(() => true);
  const continuousPlaybackErrorRef = useRef(() => {});
  // 本会话已自动下载过的歌 key,避免同一首反复播放重复拉流(后端下载不幂等、每次覆盖)。
  const autoDownloadedRef = useRef(new Set());

  if (!playbackPageIDRef.current) {
    playbackPageIDRef.current = globalThis.crypto?.randomUUID?.()
      || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  if (!playbackBundleRef.current && globalThis.document) {
    playbackBundleRef.current = [...document.scripts]
      .map((script) => script.src || '')
      .find((src) => /\/assets\/index-[^/]+\.js(?:\?|$)/.test(src))
      ?.split('/').pop() || '';
  }

  const buildPlayerDiagnostic = useCallback((options) => buildPlaybackDiagnostic({
    ...options,
    pageID: playbackPageIDRef.current,
    bundle: playbackBundleRef.current,
    activeAudio: audioRef.current,
    standbyAudio: null,
    mediaSessionState: globalThis.navigator?.mediaSession?.playbackState || '',
    wasDiscarded: Boolean(globalThis.document?.wasDiscarded),
    deviceInfo: playbackDeviceInfoRef.current,
    startupTimeline: startupTimelineRef.current,
  }), []);

  // 首次提交 = React 树已挂载(Provider 已就位)。这是「JS 执行完 → 界面可用」
  // 的分界,与 jsStart(模块开始求值)之间的差就是首屏成本。
  // 空依赖只跑一次;markStartupStage 内部也只认第一次,重复调用无副作用。
  useEffect(() => {
    markStartupStage(startupTimelineRef.current, 'providerMount');
    markStartupStage(startupTimelineRef.current, 'playerReady');
  }, []);

  useEffect(() => { nowPlayingRef.current = nowPlaying; }, [nowPlaying]);
  useEffect(() => { sleepTimerRef.current = sleepTimer; }, [sleepTimer]);
  useEffect(() => {
    sleepStopAfterTrackRef.current = sleepStopAfterTrack;
    saveStopAfterTrackPreference(sleepStopAfterTrack);
  }, [sleepStopAfterTrack]);

  const revokeAudioObjectUrl = useCallback((audio) => {
    const objectUrl = audio?.dataset?.objectUrl || '';
    if (!objectUrl) return;
    URL.revokeObjectURL(objectUrl);
    delete audio.dataset.objectUrl;
  }, []);

  const destroyContinuousPlayback = useCallback(() => {
    continuousPlaybackRef.current?.destroy();
    continuousPlaybackRef.current = null;
  }, []);

  const resetAudioElement = useCallback((audio) => {
    if (!audio) return;
    destroyContinuousPlayback();
    revokeAudioObjectUrl(audio);
    try { audio.pause(); } catch { /* 已卸载或未初始化 */ }
    delete audio.dataset.playSeq;
    delete audio.dataset.songKey;
    delete audio.dataset.sourceKind;
    audio.removeAttribute('src');
    audio.load();
  }, [destroyContinuousPlayback, revokeAudioObjectUrl]);

  const revokeCoverObjectUrl = useCallback(() => {
    if (!coverObjectUrlRef.current) return;
    URL.revokeObjectURL(coverObjectUrlRef.current);
    coverObjectUrlRef.current = '';
  }, []);

  const cancelPlaybackFade = useCallback(() => {
    playbackFadeCancelRef.current?.();
    playbackFadeCancelRef.current = null;
    playbackIntentRef.current = '';
  }, []);

  const startVolumeFade = useCallback((audio, targetVolume, intent, onComplete) => {
    playbackFadeCancelRef.current?.();
    playbackIntentRef.current = intent;
    let completed = false;
    const cancel = fadeAudioVolume(audio, targetVolume, {
      onComplete: () => {
        if (playbackIntentRef.current !== intent) return;
        completed = true;
        playbackFadeCancelRef.current = null;
        playbackIntentRef.current = '';
        onComplete?.();
      },
    });
    if (!completed) playbackFadeCancelRef.current = cancel;
  }, []);

  const loadAudioForSong = useCallback(async (song, {
    autoplay = true,
    seq: requestedSeq,
    preferCache = true,
    preparedAudio = null,
    startAtSeconds = 0,
  } = {}) => {
    const seq = requestedSeq ?? ++playSeqRef.current;
    if (seq !== playSeqRef.current) return;
    const songKey = songIdentityKey(song);
    let src = '';
    let sourceKind = '';
    let objectUrl = '';
    let coverUrl = '';
    let coverMime = '';

    try {
      if (preparedAudio?.blob) {
        objectUrl = URL.createObjectURL(preparedAudio.blob);
        src = objectUrl;
        sourceKind = 'cache_preload';
        if (preparedAudio.coverBlob) {
          coverUrl = URL.createObjectURL(preparedAudio.coverBlob);
          coverMime = preparedAudio.coverMime || preparedAudio.coverBlob.type || 'image/jpeg';
        }
      }
      const cached = !src && preferCache ? await getPlayableCachedSong(song, userId) : null;
      if (cached?.blob) {
        objectUrl = URL.createObjectURL(cached.blob);
        src = objectUrl;
        sourceKind = 'cache';
        if (cached.coverBlob) {
          coverUrl = URL.createObjectURL(cached.coverBlob);
          coverMime = cached.coverMime || cached.coverBlob.type || 'image/jpeg';
        }
        touchCachedSong(song, userId).catch(() => {});
      }
    } catch {
      // IndexedDB 不可用或读取失败时,在线模式退回流播放;离线模式保持本机缓存边界。
    }

    const audio = audioRef.current;
    if (!audio) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (coverUrl) URL.revokeObjectURL(coverUrl);
      return;
    }
    if (seq !== playSeqRef.current) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (coverUrl) URL.revokeObjectURL(coverUrl);
      return;
    }
    cancelPlaybackFade();
    audio.volume = volumeRef.current;
    audio.muted = muted;

    if (!src && !offline && ENABLE_CONTINUOUS_MEDIA_SOURCE && supportsContinuousMediaSource()) {
      destroyContinuousPlayback();
      revokeAudioObjectUrl(audio);
      revokeCoverObjectUrl();
      setCachedCover({ url: '', mime: '' });
      pauseReasonRef.current = 'source_change';
      audio.dataset.playSeq = String(seq);
      audio.dataset.songKey = songKey;
      audio.dataset.sourceKind = 'media_source';

      const playback = new ContinuousMediaSourcePlayback({
        audio,
        getSegmentUrl: getPlaybackSegmentUrl,
        getNextSong: (currentSong) => pickNextSong({
          list: queueRef.current,
          current: currentSong,
          mode: modeRef.current,
          forward: true,
          auto: true,
        }),
        onBeforeSegmentChange: (segment) => continuousBeforeTrackChangeRef.current(segment),
        onSegmentChange: (segment) => continuousTrackChangeRef.current(segment),
        onDiagnostic: ({ event, song: eventSong, reason = '', start = 0, end = 0, bytes = 0 }) => {
          reportPlaybackDiagnostic(buildPlayerDiagnostic({
            event,
            audio,
            song: eventSong || song,
            reason: reason || `start=${start.toFixed?.(3) || start};end=${end.toFixed?.(3) || end};bytes=${bytes}`,
            mode: modeRef.current,
            queueLength: queueRef.current.length,
          }));
        },
        onError: (error, failedSong, detail) => continuousPlaybackErrorRef.current(error, failedSong, detail),
      });
      continuousPlaybackRef.current = playback;
      try {
        await playback.start(song, { autoplay, startAtSeconds });
        if (seq === playSeqRef.current) {
          reportPlaybackDiagnostic(buildPlayerDiagnostic({
            event: 'mse_play_resolved',
            audio,
            song,
            mode: modeRef.current,
            queueLength: queueRef.current.length,
          }));
        }
        return;
      } catch (err) {
        const isCurrentPlayback = continuousPlaybackRef.current === playback;
        if (seq !== playSeqRef.current) {
          if (isCurrentPlayback) destroyContinuousPlayback();
          return;
        }
        if (shouldKeepMediaSourceAfterStartFailure({
          error: err,
          playback,
          currentPlayback: continuousPlaybackRef.current,
        })) {
          if (audio.paused) setIsPaused(true);
          if (err?.name === 'NotAllowedError') {
            setNotice(`「${song.name}」未能自动续播，请在锁屏播放器点一次播放。`);
          }
          return;
        }
        if (isCurrentPlayback) destroyContinuousPlayback();
        reportPlaybackDiagnostic(buildPlayerDiagnostic({
          event: 'mse_start_failed',
          audio,
          song,
          reason: `${err?.name || 'Error'}:${err?.message || ''}`,
          mode: modeRef.current,
          queueLength: queueRef.current.length,
        }));
        console.warn('连续媒体管线启动失败，回退原生流播放', err);
      }
    }

    if (!src && !offline) {
      src = getStreamUrl(song);
      sourceKind = 'network';
    }

    revokeCoverObjectUrl();
    setCachedCover({ url: '', mime: '' });
    if (!src) {
      resetAudioElement(audio);
      setIsPaused(true);
      setNotice(`「${song.name}」还没有缓存到本机，离线模式无法播放。`);
      return;
    }
    pauseReasonRef.current = 'source_change';
    destroyContinuousPlayback();
    if (Number(startAtSeconds) > 0) resumeRef.current = Number(startAtSeconds);
    replaceAudioSource(audio, {
      src,
      playSeq: seq,
      songKey,
      sourceKind,
      objectUrl,
    });
    coverObjectUrlRef.current = coverUrl;
    setCachedCover({ url: coverUrl, mime: coverMime });
    if (autoplay) {
      try {
        await audio.play();
        if (seq === playSeqRef.current) {
          reportPlaybackDiagnostic(buildPlayerDiagnostic({
            event: 'play_resolved',
            audio,
            song,
            mode: modeRef.current,
            queueLength: queueRef.current.length,
          }));
        }
      } catch (err) {
        if (seq === playSeqRef.current) {
          setIsPaused(true);
          setNotice(`「${song.name}」未能自动续播，请在锁屏播放器点一次播放。`);
        }
        reportPlaybackDiagnostic(buildPlayerDiagnostic({
          event: 'autoplay_rejected',
          audio,
          song,
          reason: `${err?.name || 'Error'}:${err?.message || ''}`,
          mode: modeRef.current,
          queueLength: queueRef.current.length,
        }));
        console.warn('自动续播失败', err);
      }
    }
  }, [buildPlayerDiagnostic, cancelPlaybackFade, destroyContinuousPlayback, muted, offline, resetAudioElement, revokeAudioObjectUrl, revokeCoverObjectUrl, userId]);

  continuousPlaybackErrorRef.current = (error, failedSong, detail = {}) => {
    const current = nowPlayingRef.current;
    if (!current || songIdentityKey(current) !== songIdentityKey(failedSong)) return;
    // 锁屏状态销毁 MediaSource、替换成普通 audio.src 会让 Android/Chromium
    // 重新申请媒体会话和音频焦点，真实日志已证明新流开始后会立刻被暂停。
    // 分块请求、浏览器解码和 SourceBuffer 配额错误都可能到达这里。失败时保留
    // 当前媒体会话和已缓冲音频，禁止再自动换 src；文案不得误报成网络或锁屏。
    const bufferedSeconds = Number(detail?.bufferedSeconds || 0);
    setNotice(describePipelineFailureNotice({
      song: failedSong,
      bufferedSeconds,
      reason: detail?.reason || '',
      retryable: detail?.retryable !== false,
    }));
    if (bufferedSeconds <= 0.5) {
      // 一秒钟都没缓冲: 管线已 failed, 不会再自动续播。同步把"正在播放"的界面状态
      // 收回来, 否则播放器仍显示播放中而实际全程静音, 用户只会反复点播放。
      setIsPaused(true);
    }
    console.warn('连续播放缓冲异常，保留当前媒体会话', error);
  };

  useEffect(() => {
    let cancelled = false;
    if (!userId) return undefined;
    const userAgentData = globalThis.navigator?.userAgentData;
    if (!userAgentData?.getHighEntropyValues) return undefined;
    userAgentData.getHighEntropyValues(['model', 'platformVersion']).then((values) => {
      if (cancelled) return;
      playbackDeviceInfoRef.current = `model=${values.model || ''};platform_version=${values.platformVersion || ''}`;
      reportPlaybackDiagnostic(buildPlayerDiagnostic({
        event: 'device_info',
        audio: audioRef.current,
        song: nowPlayingRef.current,
        mode: modeRef.current,
        queueLength: queueRef.current.length,
      }));
    }).catch((err) => {
      console.debug('读取设备诊断信息失败', err);
    });
    return () => { cancelled = true; };
  }, [buildPlayerDiagnostic, userId]);

  useEffect(() => {
    if (!userId) return;
    const navigationType = globalThis.performance?.getEntriesByType?.('navigation')?.[0]?.type || '';
    reportPlaybackDiagnostic(buildPlayerDiagnostic({
      event: 'page_loaded',
      audio: audioRef.current,
      song: nowPlayingRef.current,
      reason: `navigation=${navigationType}`,
      mode: modeRef.current,
      queueLength: queueRef.current.length,
    }));
  }, [buildPlayerDiagnostic, userId]);

  useEffect(() => () => {
    playSeqRef.current += 1;
    prefetchSeqRef.current += 1;
    seekRequestRef.current += 1;
    if (seekTimerRef.current != null) globalThis.clearTimeout(seekTimerRef.current);
    prefetchControllerRef.current?.abort();
    cancelPlaybackFade();
    resetAudioElement(audioRef.current);
    revokeCoverObjectUrl();
  }, [cancelPlaybackFade, resetAudioElement, revokeCoverObjectUrl]);

  // 音量/静音应用到 audio 元素,并持久化音量。
  useEffect(() => {
    volumeRef.current = volume;
    mutedRef.current = muted;
    const audio = audioRef.current;
    if (audio) {
      audio.muted = muted;
      if (playbackIntentRef.current === 'play' && !audio.paused) {
        startVolumeFade(audio, volume, 'play');
      } else if (playbackIntentRef.current !== 'pause') {
        audio.volume = volume;
      }
    }
    localStorage.setItem(VOLUME_KEY, String(volume));
  }, [muted, startVolumeFade, volume]);

  const setVolume = useCallback((v) => {
    const nv = Math.min(1, Math.max(0, v));
    setVolumeState(nv);
    if (nv > 0) setMuted(false); // 拖动音量自动取消静音
    // 拖动/滚轮是用户直接操作,必须**立即**落到 audio 上。
    // 只靠下面的 effect 不够:恢复播放的淡入期间(playbackIntentRef==='play')走
    // startVolumeFade,从当前音量用 220ms 渐变过去;拖动是每帧一次,每帧都重启
    // 一次 220ms 渐变,音量就永远落后于滑块 —— 用户报的「拖动不同步」。
    // 暂停淡出中('pause')不动:那条渐变负责 audio.pause(),打断会让歌停不下来。
    const audio = audioRef.current;
    if (audio && playbackIntentRef.current !== 'pause') {
      if (playbackIntentRef.current === 'play') cancelPlaybackFade();
      if (nv > 0) audio.muted = false;
      audio.volume = nv;
    }
  }, [cancelPlaybackFade]);

  const toggleMute = useCallback(() => setMuted((m) => !m), []);

  const pauseWithFade = useCallback((reason = 'user') => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playbackIntentRef.current === 'play' && audio.paused) {
      cancelPlaybackFade();
      audio.volume = volumeRef.current;
      return;
    }
    if (audio.paused) return;
    pauseReasonRef.current = reason;
    startVolumeFade(audio, 0, 'pause', () => {
      audio.pause();
      audio.volume = volumeRef.current;
    });
  }, [cancelPlaybackFade, startVolumeFade]);

  const resumeWithFade = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio || !nowPlayingRef.current) return;

    playbackFadeCancelRef.current?.();
    playbackFadeCancelRef.current = null;
    playbackIntentRef.current = 'play';
    audio.volume = 0;
    try {
      await audio.play();
    } catch {
      if (playbackIntentRef.current === 'play') {
        playbackIntentRef.current = '';
        audio.volume = volumeRef.current;
      }
      return;
    }
    if (playbackIntentRef.current !== 'play') {
      audio.pause();
      audio.volume = volumeRef.current;
      return;
    }
    startVolumeFade(audio, volumeRef.current, 'play');
  }, [startVolumeFade]);

  const clearSleepTimer = useCallback(() => {
    sleepTimerRef.current = null;
    setSleepTimer(null);
    setSleepRemainingMs(0);
  }, []);

  const stopPlaybackForSleepTimer = useCallback((message = '睡眠定时已停止播放。') => {
    // 先把定时清掉再暂停: pauseWithFade 结束时会触发 pause / timeupdate 回调,
    // 那些回调里还会再走一次到点判定; 若这时 ref 仍指向已到点的 timer, 会重复暂停并复写提示。
    sleepTimerRef.current = null;
    setSleepTimer(null);
    setSleepRemainingMs(0);
    pauseWithFade('sleep_timer');
    setNotice(message);
  }, [pauseWithFade]);

  const startSleepTimer = useCallback((minutes) => {
    const timer = createSleepTimer(minutes);
    if (!timer) return;
    sleepTimerRef.current = timer;
    setSleepTimer(timer);
    setSleepRemainingMs(getSleepTimerRemainingMs(timer));
    setNotice(`睡眠定时已设置为 ${minutes} 分钟。`);
  }, []);

  const cancelSleepTimer = useCallback(() => {
    clearSleepTimer();
    setNotice('睡眠定时已取消。');
  }, [clearSleepTimer]);

  const setSleepStopAfterTrack = useCallback((enabled) => {
    setSleepStopAfterTrackState(Boolean(enabled));
  }, []);

  // 恢复上次播放:登录后(userId 确定)读 localStorage,加载上次的歌+队列+进度,
  // 但不自动播放(浏览器禁 autoplay)——只把进度暂存 resumeRef,onLoadedMetadata 时 seek。
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    try {
      const raw = localStorage.getItem(playbackKey(userId));
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!saved || !saved.song) return;
      const q = Array.isArray(saved.queue) && saved.queue.length ? saved.queue : [saved.song];
      queueRef.current = q;
      setQueue(q);
      resumeRef.current = saved.cur > 0 ? saved.cur : null;
      nowPlayingRef.current = saved.song;
      setNowPlaying(saved.song);
      // 预载音频(paused 状态),onLoadedMetadata 会 seek 到 resumeRef
      setTimeout(() => loadAudioForSong(saved.song, {
        autoplay: false,
        startAtSeconds: saved.cur > 0 ? saved.cur : 0,
      }), 0);
    } catch { /* 损坏数据忽略 */ }
  }, [loadAudioForSong, userId]);

  // 保存当前播放快照(节流:由调用点控制频率)。
  const savePlayback = useCallback((cur) => {
    try {
      const song = nowPlayingRef.current;
      if (!song) return;
      localStorage.setItem(playbackKey(userId), JSON.stringify({
        song,
        queue: queueRef.current,
        cur: cur > 0 ? cur : 0,
      }));
    } catch { /* 配额满等忽略 */ }
  }, [userId]);

  useEffect(() => {
    if (!sleepTimer) return undefined;

    const reconcile = () => {
      const timer = sleepTimerRef.current;
      if (!timer) return;
      const remaining = getSleepTimerRemainingMs(timer);
      setSleepRemainingMs(remaining);
      if (remaining > 0) return;

      const audio = audioRef.current;
      if (sleepStopAfterTrackRef.current && nowPlayingRef.current && audio && !audio.paused) {
        if (!timer.pendingEndOfTrack) {
          const pendingTimer = { ...timer, pendingEndOfTrack: true };
          sleepTimerRef.current = pendingTimer;
          setSleepTimer(pendingTimer);
          setNotice('睡眠定时已到点，播完当前歌曲后停止。');
        }
        return;
      }

      stopPlaybackForSleepTimer();
    };

    // 让音频 timeupdate 也能推进到点判定(见 sleepReconcileRef 的说明)。
    sleepReconcileRef.current = reconcile;

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') reconcile();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', reconcile);
    window.addEventListener('focus', reconcile);
    reconcile();
    const id = window.setInterval(reconcile, 1000);
    return () => {
      sleepReconcileRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', reconcile);
      window.removeEventListener('focus', reconcile);
      window.clearInterval(id);
    };
  }, [sleepTimer, stopPlaybackForSleepTimer]);

  const startPlay = useCallback((song, { preparedAudio = null } = {}) => {
    const seq = ++playSeqRef.current;
    const nextSong = normalizeSong(song);
    resumeRef.current = null;
    seekRestartMarkerRef.current = '';
    // 换歌必须清掉上一首的拖动/跳转闸门,否则新歌进度会被旧目标压住。
    resetScrubState(scrubRef.current);
    seekRequestRef.current += 1;
    if (seekTimerRef.current != null) {
      globalThis.clearTimeout(seekTimerRef.current);
      seekTimerRef.current = null;
    }
    prefetchSeqRef.current += 1;
    prefetchControllerRef.current?.abort();
    prefetchControllerRef.current = null;
    preparedNextRef.current = null;
    beginPlaybackTransition({
      song: nextSong,
      seq,
      offline,
      preparedAudio,
      selectSong: (selectedSong) => {
        // 音频事件可能早于 React 下一次渲染；ref 必须同步切到新歌，
        // 否则 playing/error 会被误判成上一首的陈旧事件。
        nowPlayingRef.current = selectedSong;
        setNowPlaying(selectedSong);
      },
      loadAudio: loadAudioForSong,
    }).catch((err) => console.warn('加载歌曲失败', err));
  }, [loadAudioForSong, offline]);

  // play(song, list):list 为当前列表(队列),用于上/下一首与失败自动跳
  const play = useCallback((song, list = []) => {
    const q = (Array.isArray(list) && list.length ? list : [song]).map(normalizeSong);
    const target = normalizeSong(song);
    queueRef.current = q;
    setQueue(q);
    triedRef.current = new Set();
    switchTriedRef.current = new Set();
    setNotice('');
    startPlay(target);
  }, [startPlay]);

  // playFromQueue:从队列面板点击某首,直接播放(不改变队列)
  const playFromQueue = useCallback((song) => {
    triedRef.current = new Set();
    switchTriedRef.current = new Set();
    setNotice('');
    startPlay(song);
  }, [startPlay]);

  // 计算下一首。auto=true 表示自动续播(歌曲自然结束):order 模式到队尾返回 null(停止);
  // auto=false 表示用户手动点上/下一首:任何模式都绕回(不停)。
  // shuffle 随机;loop/repeat/手动 均环绕。
  const pickNext = useCallback((cur, forward = true, auto = false) => {
    return pickNextSong({
      list: queueRef.current,
      current: cur,
      mode: modeRef.current,
      forward,
      auto,
    });
  }, []);

  const prepareFollowingSong = useCallback((cur) => {
    prefetchSeqRef.current += 1;
    const prefetchSeq = prefetchSeqRef.current;
    prefetchControllerRef.current?.abort();
    prefetchControllerRef.current = null;
    preparedNextRef.current = null;

    // 在线播放保持一个常驻 audio；不要用第二个媒体元素预载，避免 Android
    // Chromium 为多个播放器反复申请音频焦点。后台切歌会在 ended 同一调用栈
    // 直接给这个 audio 换流地址。这里只为纯离线模式提前读取 IndexedDB Blob。
    if (!offline) return;

    const nextSong = modeRef.current === 'repeat' ? cur : pickNext(cur, true, true);
    if (!nextSong) return;

    const storePrepared = (prepared, reason) => {
      if (prefetchSeq !== prefetchSeqRef.current) return;
      preparedNextRef.current = prepared;
      reportPlaybackDiagnostic(buildPlayerDiagnostic({
        event: 'prefetch_ready',
        audio: audioRef.current,
        song: cur,
        nextSong: prepared.song,
        reason,
        mode: modeRef.current,
        queueLength: queueRef.current.length,
      }));
    };

    const controller = new AbortController();
    prefetchControllerRef.current = controller;
    getPlayableCachedSong(nextSong, userId).then((cached) => {
      if (!cached?.blob || controller.signal.aborted) return;
      if (prefetchSeq !== prefetchSeqRef.current) return;
      storePrepared(createPreparedAudio({
        currentSong: cur,
        nextSong,
        mode: modeRef.current,
        blob: cached.blob,
        mime: cached.mime || cached.blob.type || '',
        coverBlob: cached.coverBlob || null,
        coverMime: cached.coverMime || '',
      }), `kind=cache_preload;state=source_configured;bytes=${cached.blob.size}`);
    }).catch((err) => {
      if (controller.signal.aborted || err?.name === 'AbortError') return;
      reportPlaybackDiagnostic(buildPlayerDiagnostic({
        event: 'prefetch_failed',
        audio: audioRef.current,
        song: cur,
        nextSong,
        reason: `${err?.name || 'Error'}:${err?.message || ''}`,
        mode: modeRef.current,
        queueLength: queueRef.current.length,
      }));
      console.warn('离线预载下一首失败', err);
    });
  }, [buildPlayerDiagnostic, offline, pickNext, userId]);

  // 手动下一首/上一首
  const next = useCallback(() => {
    const cur = nowPlayingRef.current;
    if (!cur) return;
    triedRef.current = new Set();
    switchTriedRef.current = new Set();
    const n = pickNext(cur, true);
    const preparedAudio = preparedAudioForTransition(preparedNextRef.current, cur, n, modeRef.current);
    if (n) startPlay(n, { preparedAudio });
  }, [pickNext, startPlay]);

  const prev = useCallback(() => {
    const cur = nowPlayingRef.current;
    if (!cur) return;
    triedRef.current = new Set();
    switchTriedRef.current = new Set();
    const p = pickNext(cur, false);
    if (p) startPlay(p);
  }, [pickNext, startPlay]);

  const togglePlay = useCallback(() => {
    const a = audioRef.current;
    if (!a || !nowPlayingRef.current) return;
    if (shouldResumePlayback(a.paused, playbackIntentRef.current)) {
      // 用户明确请求播放的时刻(与原生侧同名同义)。
      // 冷启动恢复后 App 不会自动发声,这一下通常是用户发现没声音后手动点的;
      // 记下它才能把"启动成本"与"起播成本"分开。只认第一次。
      markStartupStage(startupTimelineRef.current, 'playRequest');
      resumeWithFade();
    } else {
      pauseWithFade();
    }
  }, [pauseWithFade, resumeWithFade]);

  const cycleMode = useCallback(() => {
    setMode((currentMode) => {
      const nextMode = nextPlaybackMode(currentMode);
      // 短歌曲可能在 React effect 运行前就完成整首预缓冲。模式按钮必须同步
      // 更新回调读取的 ref，避免 UI 已显示单曲循环而 MSE 仍预接列表下一首。
      modeRef.current = nextMode;
      return nextMode;
    });
  }, []);

  const recordStartedSong = useCallback((song, marker) => {
    if (offline || !song || !marker || recordedPlaySeqRef.current === marker) return;
    const seekMarker = seekRestartMarkerRef.current;
    if (seekMarker && String(marker).startsWith(`${seekMarker}:`)) {
      recordedPlaySeqRef.current = marker;
      return;
    }
    seekRestartMarkerRef.current = '';
    recordedPlaySeqRef.current = marker;
    recordPlayHistory(song);
    const plan = autoDownloadOnPlayPlan(song, downloadedCopy);
    if (!plan.download) return;
    const dlKey = songIdentityKey(song);
    if (!dlKey || autoDownloadedRef.current.has(dlKey)) return;
    autoDownloadedRef.current.add(dlKey);
    saveToServer(song)
      .then((result) => {
        if (serverSaveSucceeded(result)) return;
        // 升级失败即放弃本次会话(保留 dlKey 不再重试);首次下载失败保留重试语义。
        retainAutoDownloadAttempt(autoDownloadedRef.current, dlKey, plan.upgrade);
        // 后端回了 200 但 saved/recorded 不为 true:文件没真正入库。
        // 不留痕的话用户只会看到「播放不再自动缓存」,却拿不到任何线索。
        console.warn('自动下载到服务器未成功', song?.name, result);
      })
      .catch((error) => {
        // 音质升级失败必须放弃本次会话:否则每次播放都会把同一份文件重写一次。
        retainAutoDownloadAttempt(autoDownloadedRef.current, dlKey, plan.upgrade);
        console.warn('自动下载到服务器失败', song?.name, error);
      });
  }, [downloadedCopy, offline]);

  const activateContinuousTrack = useCallback(({ song, start = 0, end = 0, index = 0 }) => {
    const audio = audioRef.current;
    if (!audio || audio.dataset?.sourceKind !== 'media_source') return;
    const selectedSong = normalizeSong(song);
    nowPlayingRef.current = selectedSong;
    setNowPlaying(selectedSong);
    audio.dataset.songKey = songIdentityKey(selectedSong);
    triedRef.current = new Set();
    switchTriedRef.current = new Set();
    const local = continuousPlaybackRef.current?.currentLocalProgress(audio.currentTime)
      || { cur: 0, dur: selectedSong.duration || Math.max(0, end - start) };
    setProgress(local);
    recordStartedSong(selectedSong, `${audio.dataset.playSeq}:${songIdentityKey(selectedSong)}:${index}`);
    reportPlaybackDiagnostic(buildPlayerDiagnostic({
      event: index === 0 ? 'mse_track_active' : 'mse_track_transition',
      audio,
      song: selectedSong,
      reason: `segment=${index};start=${start};end=${end}`,
      mode: modeRef.current,
      queueLength: queueRef.current.length,
    }));
  }, [buildPlayerDiagnostic, recordStartedSong]);
  continuousTrackChangeRef.current = activateContinuousTrack;

  const beforeContinuousTrackChange = useCallback(() => {
    if (!shouldStopAtTrackEnd(sleepTimerRef.current, sleepStopAfterTrackRef.current)) return true;
    const audio = audioRef.current;
    const local = continuousPlaybackRef.current?.currentLocalProgress(audio?.currentTime || 0);
    pauseReasonRef.current = 'sleep_timer';
    clearSleepTimer();
    setIsPaused(true);
    savePlayback(local?.dur || local?.cur || 0);
    setNotice('睡眠定时已在本曲结束后停止播放。');
    return false;
  }, [clearSleepTimer, savePlayback]);
  continuousBeforeTrackChangeRef.current = beforeContinuousTrackChange;

  const seek = useCallback((sec) => {
    const audio = audioRef.current;
    if (!audio) return;
    const song = nowPlayingRef.current;
    if (!song) return;
    const duration = Number(progress.dur || song?.duration || 0);
    const upperBound = duration > 0 ? Math.max(0, duration - 0.05) : Number(sec || 0);
    const target = Math.max(0, Math.min(Number(sec || 0), upperBound));
    setProgress((current) => ({ cur: target, dur: current.dur || duration }));
    resumeRef.current = null;
    // 跳转闸门:从现在起,播放器报来的旧位置一律丢弃,直到它报到目标附近或超时。
    // 不加这一层时,下面写进 state 的目标会被同一次拖动期间到达的 timeupdate
    // 用它仍在报的旧时间覆盖 → 拇指一松进度条就弹回去(用户报的正是这个)。
    armSeekTarget(scrubRef.current, target);

    seekRequestRef.current += 1;
    const request = seekRequestRef.current;
    if (seekTimerRef.current != null) {
      globalThis.clearTimeout(seekTimerRef.current);
      seekTimerRef.current = null;
    }

    const playback = continuousPlaybackRef.current;
    if (audio.dataset?.sourceKind !== 'media_source' || !playback) {
      audio.currentTime = target;
      return;
    }
    if (playback.seekLocal(target)) return;
    resumeRef.current = target;

    const expectedSongKey = songIdentityKey(song);
    const autoplay = !audio.paused;
    seekTimerRef.current = globalThis.setTimeout(() => {
      seekTimerRef.current = null;
      if (request !== seekRequestRef.current) return;
      const currentAudio = audioRef.current;
      const currentSong = nowPlayingRef.current;
      if (!currentAudio || songIdentityKey(currentSong) !== expectedSongKey) return;
      if (currentAudio.dataset?.sourceKind === 'media_source'
        && continuousPlaybackRef.current?.seekLocal(target)) {
        resumeRef.current = null;
        return;
      }

      prefetchSeqRef.current += 1;
      prefetchControllerRef.current?.abort();
      prefetchControllerRef.current = null;
      preparedNextRef.current = null;
      resumeRef.current = target;
      const seq = ++playSeqRef.current;
      seekRestartMarkerRef.current = `${seq}:${songIdentityKey(currentSong)}`;
      loadAudioForSong(currentSong, {
        autoplay,
        seq,
        preferCache: false,
        startAtSeconds: target,
      }).catch((err) => console.warn('按目标进度重建播放管线失败', err));
    }, SEEK_REBUILD_DEBOUNCE_MS);
  }, [loadAudioForSong, progress.dur]);

  // 进度更新:刷新进度条 + 节流保存播放快照(每 5 秒)。
  const lastSaveRef = useRef(0);
  const handleTimeUpdate = useCallback((e) => {
    const audio = e.currentTarget;
    const song = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    if (!isCurrentAudioEvent(audio, playSeqRef.current, song)) return;
    let cur = audio.currentTime;
    let dur = audio.duration || 0;
    if (audio.dataset?.sourceKind === 'media_source' && continuousPlaybackRef.current) {
      if (resumeRef.current != null && isFinite(resumeRef.current)) {
        if (continuousPlaybackRef.current.seekLocal(resumeRef.current)) {
          resumeRef.current = null;
        } else {
          setProgress({ cur: resumeRef.current, dur: Number(song?.duration || 0) });
          return;
        }
      }
      const local = continuousPlaybackRef.current.handleTimeUpdate(audio.currentTime);
      cur = local.cur;
      dur = local.dur;
    }
    // 拖动/跳转仲裁:播放器还在报旧位置时,绝不能用它覆盖界面上刚拖到的目标。
    // 注意心跳(下面睡眠定时那段)不受影响 —— 它只关心"还在走",与显示位置无关。
    const applyReport = shouldApplyProgressReport(scrubRef.current, cur);
    if (applyReport) setProgress({ cur, dur });
    // 后台标签页会把 setInterval 限流到每分钟甚至冻结,而音频 timeupdate 仍在正常触发。
    // 睡眠定时「到点立刻停播」这条路径必须靠这个心跳兜住,否则页面被挂到后台就不停了。
    // 只在真正到点时推进:reconcile 会写 sleepRemainingMs,而 timeupdate 每秒 4 次,
    // 无条件调用等于把剩余时间的展示刷新率也抬到 4Hz(纯浪费渲染,倒计时看着还发抖)。
    const sleepTimerNow = sleepTimerRef.current;
    if (sleepTimerNow && getSleepTimerRemainingMs(sleepTimerNow) <= 0) {
      sleepReconcileRef.current?.();
    }
    // 旧位置的报时也不能写进播放快照,否则刷新后会恢复到回弹前的位置。
    if (!applyReport) return;
    const now = Date.now();
    if (now - lastSaveRef.current > 5000) {
      lastSaveRef.current = now;
      savePlayback(cur);
    }
  }, [nowPlaying, savePlayback]);

  // 元数据加载完成:更新时长 + 若有待恢复进度则 seek 过去(只定位不播放)。
  const handleLoadedMetadata = useCallback((e) => {
    const audio = e.currentTarget;
    const song = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    if (!isCurrentAudioEvent(audio, playSeqRef.current, song)) return;
    if (audio.dataset?.sourceKind === 'media_source') {
      if (resumeRef.current != null && isFinite(resumeRef.current)) {
        setProgress({ cur: resumeRef.current, dur: Number(song?.duration || 0) });
        return;
      }
      const local = continuousPlaybackRef.current?.currentLocalProgress(audio.currentTime)
        || { cur: 0, dur: Number(song?.duration || 0) };
      setProgress(local);
      return;
    }
    const dur = audio.duration || 0;
    // 重建管线后元数据会重新加载一次,此刻 audio.currentTime 是 0;
    // 若刚拖过进度,这个 0 会把拇指位置打回去 —— 同样要过一遍仲裁。
    if (shouldApplyProgressReport(scrubRef.current, audio.currentTime)) {
      setProgress({ cur: audio.currentTime, dur });
    } else {
      setProgress((current) => ({ cur: current.cur, dur }));
    }
    if (resumeRef.current != null && isFinite(resumeRef.current)) {
      const t = Math.min(resumeRef.current, dur > 0 ? dur - 1 : resumeRef.current);
      if (t > 0) { try { audio.currentTime = t; } catch { /* ignore */ } }
      resumeRef.current = null;
    }
  }, [nowPlaying]);

  const handlePlaying = useCallback((event) => {
    const cur = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    const audio = event?.currentTarget || audioRef.current;
    if (!isCurrentAudioEvent(audio, playSeqRef.current, cur)) return;
    setIsPaused(false);
    // 首次真正出声的时刻。放在事件里而不是渲染里:这是音频元素真在播
    // (readyState>=3 且未暂停)的唯一可信信号,首帧渲染不代表出声。
    markStartupStage(startupTimelineRef.current, 'firstPlaying');
    markStartupStage(startupTimelineRef.current, 'firstAudio');
    reportPlaybackDiagnostic(buildPlayerDiagnostic({
      event: 'playing',
      audio,
      song: cur,
      mode: modeRef.current,
      queueLength: queueRef.current.length,
    }));
    const seq = audio?.dataset?.playSeq || '';
    pauseReasonRef.current = '';
    if (seq && prefetchedPlaySeqRef.current !== seq) {
      prefetchedPlaySeqRef.current = seq;
      prepareFollowingSong(cur);
    }
    recordStartedSong(cur, `${seq}:${songIdentityKey(cur)}:0`);
  }, [buildPlayerDiagnostic, nowPlaying, prepareFollowingSong, recordStartedSong]);

  const handlePlay = useCallback((event) => {
    const cur = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    const audio = event?.currentTarget || audioRef.current;
    if (!isCurrentAudioEvent(audio, playSeqRef.current, cur)) return;
    setIsPaused(false);
  }, [nowPlaying]);

  const reportPauseRecoveryDiagnostic = useCallback((event, audio, song, reason) => {
    reportPlaybackDiagnostic(buildPlayerDiagnostic({
      event,
      audio,
      song,
      reason,
      mode: modeRef.current,
      queueLength: queueRef.current.length,
    }));
  }, [buildPlayerDiagnostic]);

  const recoverBackgroundPause = useCallback((audio, song, playSeq) => {
    recoveredUnexpectedPauseSeqRef.current = playSeq;
    reportPauseRecoveryDiagnostic('background_pause_recovery', audio, song, 'attempt');
    resumeUnexpectedBackgroundPause(audio).then((resumed) => {
      if (audio?.dataset?.playSeq !== playSeq) return;
      setIsPaused(!resumed);
      reportPauseRecoveryDiagnostic(
        resumed ? 'background_pause_recovered' : 'background_pause_rejected',
        audio,
        song,
        resumed ? 'play_resolved' : 'still_paused',
      );
    }).catch((err) => {
      if (audio?.dataset?.playSeq !== playSeq) return;
      setIsPaused(true);
      setNotice('后台播放被系统暂停，自动恢复失败，请在锁屏播放器点一次播放。');
      reportPauseRecoveryDiagnostic(
        'background_pause_rejected',
        audio,
        song,
        `${err?.name || 'Error'}:${err?.message || ''}`,
      );
    });
  }, [reportPauseRecoveryDiagnostic]);

  const handlePause = useCallback((event) => {
    const audio = event?.currentTarget || audioRef.current;
    const cur = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    if (!isCurrentAudioEvent(audio, playSeqRef.current, cur)) return;
    const reason = pauseReasonRef.current || (audio?.ended ? 'ended' : 'unexpected');
    const playSeq = audio?.dataset?.playSeq || '';
    pauseReasonRef.current = '';
    const savedTime = resumeRef.current != null
      ? resumeRef.current
      : audio?.dataset?.sourceKind === 'media_source'
        ? continuousPlaybackRef.current?.currentLocalProgress(audio?.currentTime || 0)?.cur || 0
        : audio?.currentTime || 0;
    savePlayback(savedTime);
    reportPauseRecoveryDiagnostic('pause', audio, cur, reason);
    if (shouldDeferPausedStateToEndedHandler(reason)) return;
    const shouldRecover = shouldRecoverUnexpectedBackgroundPause({
      reason,
      sourceKind: audio?.dataset?.sourceKind || '',
      ended: Boolean(audio?.ended),
      playSeq,
      recoveredPlaySeq: recoveredUnexpectedPauseSeqRef.current,
    });
    if (!shouldRecover) {
      setIsPaused(true);
      return;
    }
    recoverBackgroundPause(audio, cur, playSeq);
  }, [nowPlaying, recoverBackgroundPause, reportPauseRecoveryDiagnostic, savePlayback]);

  const handleBufferEvent = useCallback((event) => {
    const audio = event?.currentTarget || audioRef.current;
    const cur = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    if (!isCurrentAudioEvent(audio, playSeqRef.current, cur)) return;
    reportPlaybackDiagnostic(buildPlayerDiagnostic({
      event: event.type,
      audio,
      song: cur,
      mode: modeRef.current,
      queueLength: queueRef.current.length,
    }));
  }, [buildPlayerDiagnostic, nowPlaying]);

  // 播放结束:repeat 重播当前,否则跳下一首
  const handleEnded = useCallback((event) => {
    const cur = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    const audio = event?.currentTarget || audioRef.current;
    if (!isCurrentAudioEvent(audio, playSeqRef.current, cur)) {
      reportPlaybackDiagnostic(buildPlayerDiagnostic({
        event: 'ended_ignored',
        audio,
        song: cur,
        reason: `expected_seq=${playSeqRef.current}`,
        mode: modeRef.current,
        queueLength: queueRef.current.length,
      }));
      return;
    }
    if (shouldStopAtTrackEnd(sleepTimerRef.current, sleepStopAfterTrackRef.current)) {
      clearSleepTimer();
      setIsPaused(true);
      savePlayback(audio?.currentTime || audio?.duration || 0);
      setNotice('睡眠定时已在本曲结束后停止播放。');
      return;
    }
    if (audio?.dataset?.sourceKind === 'media_source') {
      const local = continuousPlaybackRef.current?.currentLocalProgress(audio?.currentTime || 0);
      reportPlaybackDiagnostic(buildPlayerDiagnostic({
        event: 'mse_queue_exhausted',
        audio,
        song: cur,
        mode: modeRef.current,
        queueLength: queueRef.current.length,
      }));
      setIsPaused(true);
      savePlayback(local?.dur || local?.cur || 0);
      return;
    }
    triedRef.current = new Set();
    switchTriedRef.current = new Set();
    const planned = preparedNextRef.current;
    const plannedForMode = planned?.mode === modeRef.current ? planned : null;
    const n = modeRef.current === 'repeat'
      ? cur
      : plannedForMode?.currentKey === songIdentityKey(cur) && plannedForMode.song
        ? plannedForMode.song
        : pickNext(cur, true, true); // auto 续播:order 到尾则停
    const preparedAudio = preparedAudioForTransition(plannedForMode, cur, n, modeRef.current);
    reportPlaybackDiagnostic(buildPlayerDiagnostic({
      event: n ? 'ended_transition' : 'queue_exhausted',
      audio,
      song: cur,
      nextSong: n,
      mode: modeRef.current,
      queueLength: queueRef.current.length,
    }));
    if (preparedAudio) {
      reportPlaybackDiagnostic(buildPlayerDiagnostic({
        event: 'prefetch_consumed',
        audio,
        song: cur,
        nextSong: n,
        reason: `kind=cache_preload;bytes=${preparedAudio.blob?.size || 0}`,
        mode: modeRef.current,
        queueLength: queueRef.current.length,
      }));
    }
    if (n) startPlay(n, { preparedAudio });
    else setIsPaused(true);
  }, [buildPlayerDiagnostic, clearSleepTimer, nowPlaying, pickNext, savePlayback, startPlay]);

  // audio 报错(死链/无法播放)→ 先自动换源,失败后再跳下一首没试过的
  const handleError = useCallback(async (event) => {
    const cur = resolveCurrentPlaybackSong(nowPlayingRef.current, nowPlaying);
    if (!cur) return;
    const audio = event?.currentTarget || audioRef.current;
    const seqAtError = playSeqRef.current;
    if (!isCurrentAudioEvent(audio, seqAtError, cur)) return;
    const curKey = songIdentityKey(cur);

    if (audio?.dataset?.sourceKind === 'media_source') {
      continuousPlaybackErrorRef.current(audio?.error || new Error('MediaSource decode error'), cur);
      return;
    }

    if (!offline && ['cache', 'cache_preload'].includes(audio?.dataset?.sourceKind)) {
      setNotice(`「${cur.name}」本机音频无法播放，正在重新拉取当前源…`);
      if (['cache', 'cache_preload'].includes(audio?.dataset?.sourceKind)) {
        try {
          await deleteCachedSong(cur, userId);
        } catch (err) {
          console.warn('删除损坏本机缓存失败', err);
        }
      }
      if (seqAtError !== playSeqRef.current || songIdentityKey(nowPlayingRef.current || {}) !== curKey) return;
      const retrySeq = ++playSeqRef.current;
      loadAudioForSong(cur, { autoplay: true, seq: retrySeq, preferCache: false })
        .catch((err) => console.warn('重新拉取当前源失败', err));
      return;
    }

    if (!offline && audio?.dataset?.sourceKind === 'network') {
      const authenticated = await ensurePlaybackSession(getMe);
      if (!authenticated) {
        if (seqAtError !== playSeqRef.current || songIdentityKey(nowPlayingRef.current || {}) !== curKey) return;
        try {
          cancelPlaybackFade();
          pauseReasonRef.current = 'auth_expired';
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
        } catch { /* ignore */ }
        setIsPaused(true);
        setNotice('登录状态已失效，请重新登录后再播放。');
        return;
      }
    }

    const switchKey = switchAttemptKey(cur);
    const canSwitchSource = !offline && cur.source && cur.source !== 'local' && cur.name && !switchTriedRef.current.has(switchKey);
    // ★ failureReason 必须在**函数作用域**声明,不能写在下面的 if 块里
    //   (2026-11 全库扫描时被 ESLint no-undef 抓出的真实缺陷):
    //   块内 `let` 出了块就不存在,而下面的"已自动切换下一首 / 队列到头"两段
    //   提示也在用它 —— 一旦走到那些分支,运行时会抛 ReferenceError,
    //   表现是"点歌失败后播放器彻底没反应"(连兜底提示都不出来)。
    //   这条路径平时不易触发,所以一直没暴露。
    let failureReason = '';
    if (canSwitchSource) {
      switchTriedRef.current.add(switchKey);
      // 换源前先问清"到底为什么放不出":
      //
      // 媒体元素拿不到 HTTP 响应头,后端其实已经按 classifyPlaybackOpenError 把
      // 原因分好类并写进 X-Melodex-Playback-Reason / -Retryable,只是原生流这条路径
      // 前端读不到。所以只在**已经失败**时补一次 Range: bytes=0-1 的探针(此时多一次
      // 往返无所谓,开播路径不受影响),拿到真实原因后提示用户,而不是笼统一句"无法播放"。
      // 真实事故(2026-11-22):酷我付费曲 fpay=1 连取址都不发 → 404,用户只看到
      // "当前源无法播放,正在自动换源",既不知道是要会员,也不知道换源是不是正解。
      try {
        const probe = await probePlaybackAvailability(cur);
        if (probe && probe.ok === false && probe.reason) failureReason = probe.reason;
      } catch { /* 探针失败不阻断换源 */ }
      if (seqAtError !== playSeqRef.current || songIdentityKey(nowPlayingRef.current || {}) !== curKey) return;
      setNotice(
        failureReason
          ? `「${cur.name}」${failureReason}，正在自动换源…`
          : `「${cur.name}」当前源无法播放，正在自动换源…`,
      );
      try {
        const replacement = await switchSongSource(cur);
        const replacementKey = songIdentityKey(replacement);
        const stillCurrent = seqAtError === playSeqRef.current
          && songIdentityKey(nowPlayingRef.current || {}) === curKey;
        if (!stillCurrent) return;
        if (stillCurrent && replacement.id && replacement.source && replacementKey !== curKey) {
          let replacedInQueue = false;
          const nextQueue = queueRef.current.map((s) => {
            if (songIdentityKey(s) !== curKey) return s;
            replacedInQueue = true;
            return replacement;
          });
          queueRef.current = replacedInQueue ? nextQueue : [replacement, ...nextQueue];
          setQueue(queueRef.current);
          setNotice(`「${cur.name}」已换到 ${songSourceText(replacement) || '可用源'}。`);
          startPlay(replacement);
          return;
        }
      } catch (err) {
        console.warn('自动换源失败', err);
      }
    }

    if (seqAtError !== playSeqRef.current || songIdentityKey(nowPlayingRef.current || {}) !== curKey) return;
    triedRef.current.add(curKey);
    const list = queueRef.current;
    const idx = list.findIndex((s) => songIdentityKey(s) === curKey);
    const nxt = list.slice(idx + 1).find((s) => !triedRef.current.has(songIdentityKey(s)));
    if (nxt) {
      setNotice(
        failureReason
          ? `「${cur.name}」${failureReason}，已自动切换下一首…`
          : `「${cur.name}」该源无法播放，已自动切换…`,
      );
      startPlay(nxt);
    } else if (failureReason) {
      // 队列也到头了:这是用户唯一能看到的结论,必须说清原因和下一步该做什么。
      setNotice(`「${cur.name}」${failureReason}。`);
    } else {
      setNotice(`「${cur.name}」暂时无法播放(可换源或稍后再试)。`);
    }
  }, [cancelPlaybackFade, loadAudioForSong, nowPlaying, offline, startPlay, userId]);

  // MediaSession:PC 全局媒体键 / 锁屏 / 通知栏 / 蓝牙耳机控制 + 元数据
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    if (nowPlaying) {
      const artworkSrc = cachedCover.url || (!offline && nowPlaying.cover ? coverProxyUrl(nowPlaying) : '');
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: nowPlaying.name || '',
        artist: nowPlaying.artist || '',
        album: nowPlaying.album || '',
        // 离线模式不请求 cover_proxy;在线时走代理解决混合内容和防盗链。
        artwork: artworkSrc
          ? [96, 192, 300, 512].map((s) => ({ src: artworkSrc, sizes: `${s}x${s}`, type: cachedCover.mime || 'image/jpeg' }))
          : [],
      });
    }
    const safe = (action, fn) => () => {
      reportPlaybackDiagnostic(buildPlayerDiagnostic({
        event: 'media_session_action',
        audio: audioRef.current,
        song: nowPlayingRef.current,
        reason: `action=${action}`,
        mode: modeRef.current,
        queueLength: queueRef.current.length,
      }));
      try {
        const pending = fn();
        if (pending && typeof pending.catch === 'function') {
          pending.catch((err) => console.warn(`MediaSession ${action} 执行失败`, err));
        }
      } catch (err) {
        console.warn(`MediaSession ${action} 执行失败`, err);
      }
    };
    // 渐变使用后台安全的定时器调度,前后台媒体键都保留淡入淡出。
    navigator.mediaSession.setActionHandler('play', safe('play', resumeWithFade));
    navigator.mediaSession.setActionHandler('pause', safe('pause', () => pauseWithFade('media_session')));
    navigator.mediaSession.setActionHandler('previoustrack', safe('previoustrack', prev));
    navigator.mediaSession.setActionHandler('nexttrack', safe('nexttrack', next));
    navigator.mediaSession.setActionHandler('stop', safe('stop', () => pauseWithFade('media_session_stop')));
    try {
      navigator.mediaSession.setActionHandler('seekto', (d) => { if (d.seekTime != null) seek(d.seekTime); });
      navigator.mediaSession.setActionHandler('seekforward', (d) => seek(progress.cur + (d.seekOffset || 10)));
      navigator.mediaSession.setActionHandler('seekbackward', (d) => seek(Math.max(0, progress.cur - (d.seekOffset || 10))));
    } catch (err) {
      console.debug('当前浏览器不支持部分 MediaSession seek 动作', err);
    }
  }, [buildPlayerDiagnostic, cachedCover, next, nowPlaying, offline, pauseWithFade, prev, progress.cur, resumeWithFade, seek]);

  // 桌面壳(Tauri)全局快捷键 → 播放器动作。
  // 浏览器里 attachDesktopShellBridge 直接返回空函数,不注册任何监听(零副作用)。
  useEffect(() => {
    return attachDesktopShellBridge({
      toggle: () => {
        // 以音频元素的真实 paused 状态为准，不信任可能陈旧的 React state。
        if (audioRef.current?.paused ?? true) resumeWithFade();
        else pauseWithFade('shell_shortcut');
      },
      prev,
      next,
    });
  }, [next, pauseWithFade, prev, resumeWithFade]);

  // 桌面壳：接收歌词窗按钮发来的控制命令。
  useEffect(() => {
    return attachLyricsCommandBridge({
      toggle: () => { togglePlay(); },
      prev,
      next,
    });
  }, [next, prev, togglePlay]);

  // 同步播放状态给 OS(playbackState 决定全局媒体键能否正确恢复/暂停)
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = nowPlaying ? (isPaused ? 'paused' : 'playing') : 'none';
  }, [isPaused, nowPlaying]);

  // 上报播放进度(OS 媒体面板显示进度条 + 改善媒体键路由)
  useEffect(() => {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const dur = progress.dur || 0;
    if (dur > 0 && progress.cur <= dur) {
      try {
        navigator.mediaSession.setPositionState({ duration: dur, playbackRate: 1, position: progress.cur || 0 });
      } catch { /* ignore */ }
    }
  }, [progress.cur, progress.dur]);


  // 进度条拖动句柄:拖动期间只认拇指(见 playerScrub.js),松手/失焦都要复位。
  // 这几个 handler 直接挂到三处真实进度条的 onPointerDown/Up/Cancel 上。
  const scrubHandlers = useMemo(() => ({
    onPointerDown: () => beginScrub(scrubRef.current),
    onPointerUp: () => endScrub(scrubRef.current),
    onPointerCancel: () => endScrub(scrubRef.current),
    // 触摸滑动的兜底:某些 WebView 在拖动中会丢失 pointerup,失焦/取消时也要复位。
    onBlur: () => endScrub(scrubRef.current),
    onKeyDown: (event) => {
      // 键盘左右键同样是"用户要跳转",期间不许播放器报时插队。
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
        beginScrub(scrubRef.current);
      }
    },
    onKeyUp: () => endScrub(scrubRef.current),
  }), []);

  // 供桌面歌词推送取「此刻的真实播放位置」（2026-11-28 修「行首回弹」）。
  //
  // ★ 必须放在 Provider 里：`resumeRef`（跳转目标）与 `scrubRef`（拖动仲裁）
  //   只有这里持有，而真正发 IPC 的 PlayerBar 拿不到它们。
  //   早先直接把 `progress.cur` 推出去 —— 那是 timeupdate 的**采样值**，
  //   最多滞后 250ms，歌词窗拿它当锚点会把位置往回拨（详见
  //   playerLyricsClock.js 头部的实测数据）。
  //
  // 读的都是 ref 与音频元素，所以这个函数恒等稳定，可以安全进 useMemo 依赖。
  const readLyricsPosition = useCallback(() => liveLyricsPosition({
    audio: audioRef.current,
    paused: pausedSnapshotRef.current,
    resume: resumeRef.current,
    pending: scrubRef.current?.dragging === true,
    fallback: progressSnapshotRef.current.cur,
  }), []);

  // 推送进度包时需要的「最新一份进度与暂停态」快照。
  //
  // ★ 必须由 Provider 提供：PlayerBar 那边的进度包是自调度定时任务，
  //   它的 effect 依赖被刻意收窄（见那段注释），直接闭包捕获 state 会永久
  //   停在启动那一刻的值。
  const readLyricsProgress = useCallback(
    () => ({ progress: progressSnapshotRef.current, paused: pausedSnapshotRef.current }),
    [],
  );

  // 把 state 同步进上面的快照 ref（供自调度的定时任务读取最新值）。
  useEffect(() => { progressSnapshotRef.current = progress; }, [progress]);
  useEffect(() => { pausedSnapshotRef.current = isPaused; }, [isPaused]);

  // 控制面 value:必须 useMemo —— 否则 Provider 每次渲染(包括 4Hz 的进度 tick)
  // 都会造出一个新对象,所有消费者照样全部重渲染,拆分就白做了。
  // 依赖列表 = value 里用到的每个状态/回调;回调本身都已被 useCallback 稳定。
  const controlValue = useMemo(() => ({
    nowPlaying, play, audioRef, notice, isPaused, mode, setMode,
    volume, setVolume, muted, toggleMute,
    cachedCoverUrl: cachedCover.url,
    queue, playFromQueue,
    sleepTimer, sleepRemainingMs, sleepStopAfterTrack,
    startSleepTimer, cancelSleepTimer, setSleepStopAfterTrack,
    isPlaying: (s) => nowPlaying && songIdentityKey(nowPlaying) === songIdentityKey(s),
    next, prev, togglePlay, seek, handleError, handleEnded, handlePlay, handlePlaying, handlePause, handleBufferEvent,
    handleTimeUpdate, handleLoadedMetadata, savePlayback,
    cycleMode,
    scrubHandlers,
    readLyricsPosition,
    readLyricsProgress,
    usesNativePlayback: false,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cachedCover.url: cachedCover 是 useRef 风格对象,内部 url 即真相
  }), [
    nowPlaying, play, isPaused, mode, setMode, volume, setVolume, muted, toggleMute,
    cachedCover.url, queue, playFromQueue,
    sleepTimer, sleepRemainingMs, sleepStopAfterTrack,
    startSleepTimer, cancelSleepTimer, setSleepStopAfterTrack,
    next, prev, togglePlay, seek, handleError, handleEnded, handlePlay, handlePlaying,
    handlePause, handleBufferEvent, handleTimeUpdate, handleLoadedMetadata, savePlayback,
    cycleMode, scrubHandlers, readLyricsPosition, readLyricsProgress,
  ]);

  // 进度 value:故意**不**做稳定化 —— 它的语义就是"每帧都变"。
  // 只被真正需要逐帧的组件订阅(PlayerBar 内的进度条/时间/歌词)。
  const progressValue = useMemo(
    () => ({ progress, setIsPaused, setProgress }),
    [progress],
  );

  return (
    <PlayerContext.Provider value={controlValue}>
      <PlayerProgressContext.Provider value={progressValue}>
        {children}
      </PlayerProgressContext.Provider>
    </PlayerContext.Provider>
  );
};

export const PlayerProvider = ({ children }) => {
  const { offline } = useAuth();
  if (isNativeAndroidPlayback() && !offline) {
    return (
      <NativePlayerProvider context={PlayerContext} progressContext={PlayerProgressContext}>
        {children}
      </NativePlayerProvider>
    );
  }
  return <WebPlayerProvider>{children}</WebPlayerProvider>;
};

export const usePlayer = () => {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer 必须在 PlayerProvider 内使用');
  return ctx;
};

/**
 * 播放进度(4Hz 更新)。**只在真正需要逐帧的组件里用** —— 读它的组件会随
 * 每次 timeupdate 重渲染。普通组件要用「当前在放什么歌」请读 usePlayer().nowPlaying。
 *
 * 独立于 usePlayer 是刻意的:见文件顶部 PlayerProgressContext 的说明。
 */
export const usePlayerProgress = () => {
  const ctx = useContext(PlayerProgressContext);
  if (!ctx) throw new Error('usePlayerProgress 必须在 PlayerProvider 内使用');
  return ctx;
};

// 播放时间统一走 utils/displayFormat 的口径(2026-11 全库扫描修正)。
//
// 这里原本有一个私有 fmtTime,不折小时:75 分钟的合集在播放条显示 `75:03`,
// 而同一屏 SongRow 显示 `1:15:03`。displayFormat.js 头部注释批评过的正是这件事,
// 只是当年没改播放器自身。现在统一到 formatPlaybackTime(未开始时给 '0:00',
// 不用列表口径的 '—' —— 播放器显示 '— / —' 会被当成故障)。
const fmtTime = formatPlaybackTime;

const MODE_LABEL = { order: '顺序', loop: '列表循环', repeat: '单曲循环', shuffle: '随机' };

// 播放模式图标:统一圆角描边风格(参考 QQ 音乐)。
// 顺序=右箭头直线 / 列表循环=回环箭头 / 单曲循环=回环+1 / 随机=交叉箭头。
const PlayModeIcon = ({ mode, size = 20 }) => {
  const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' };
  if (mode === 'shuffle') {
    return (
      <svg {...common}>
        <path d="M16 3h5v5" /><path d="M4 20 21 3" />
        <path d="M21 16v5h-5" /><path d="m15 15 6 6" /><path d="M4 4l5 5" />
      </svg>
    );
  }
  if (mode === 'loop') {
    return (
      <svg {...common}>
        <path d="m17 2 4 4-4 4" /><path d="M3 11v-1a4 4 0 0 1 4-4h14" />
        <path d="m7 22-4-4 4-4" /><path d="M21 13v1a4 4 0 0 1-4 4H3" />
      </svg>
    );
  }
  if (mode === 'repeat') {
    return (
      <svg {...common}>
        <path d="m17 2 4 4-4 4" /><path d="M3 11v-1a4 4 0 0 1 4-4h14" />
        <path d="m7 22-4-4 4-4" /><path d="M21 13v1a4 4 0 0 1-4 4H3" />
        <path d="M11 10h1v4" />
      </svg>
    );
  }
  // order 顺序:向右的直线箭头(放完停)
  return (
    <svg {...common}>
      <path d="M4 7h11" /><path d="M4 12h11" /><path d="M4 17h7" />
      <path d="m16 14 4 3-4 3" /><path d="M20 17h-5" />
    </svg>
  );
};

// 跑马灯:文字超出容器宽度才滚动,否则静态显示(避免短标题也无谓滚动)。
//
// 2026-11 重写,修掉旧版三个问题:
//   ① 旧版靠 padding-left:100% 从容器外滑进来,每轮开头都有一段空白,用户先看到的是"没有字";
//      现在两份文字首尾相接无缝循环,每轮开头停顿一下,先让人读到歌名开头;
//   ② 旧版只在 text 变化时测一次,而且测的是 inline <span> 的 scrollWidth(按规范恒为 0),
//      进入滚动态后再换短标题就回不来;现在测 inline-block 的真实宽度,并用 ResizeObserver 跟随容器;
//   ③ 旧版固定 9s 一轮,长标题飞快、短标题慢吞吞;现在按固定速度算时长(marqueeDurationSec)。
const MARQUEE_GAP_PX = 40;
const Marquee = ({ text, className }) => {
  const wrapRef = useRef(null);
  const textRef = useRef(null);
  const [distance, setDistance] = useState(0); // 0 = 不需要滚动
  useEffect(() => {
    const wrap = wrapRef.current;
    const measure = () => {
      const w = wrapRef.current;
      const t = textRef.current;
      if (!w || !t) return;
      const textWidth = t.offsetWidth;
      // 容器宽为 0(所在断点被隐藏)时不判滚动,等它显示出来再测
      const overflow = w.clientWidth > 0 && textWidth > w.clientWidth + 2;
      setDistance(overflow ? textWidth + MARQUEE_GAP_PX : 0);
    };
    measure();
    if (!wrap || typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [text]);
  const scrolling = distance > 0;
  return (
    // 根节点用 span(block):它放在 <button> 里,button 的内容只允许行内级元素。
    <span ref={wrapRef} className={`marquee block ${scrolling ? 'marquee--scrolling' : ''} ${className || ''}`}>
      <span
        key={scrolling ? 'loop' : 'still'}
        className={scrolling ? 'marquee__track' : 'block truncate'}
        style={scrolling ? {
          '--marquee-distance': `${distance}px`,
          animationDuration: `${marqueeDurationSec(distance)}s`,
        } : undefined}
      >
        <span ref={textRef} className="inline-block">{text}</span>
        {scrolling && (
          <span aria-hidden="true" className="inline-block" style={{ marginLeft: MARQUEE_GAP_PX }}>{text}</span>
        )}
      </span>
    </span>
  );
};

// 当前时间对应的歌词行索引 —— 统一走 playerLyrics.mjs 的 currentLyricIndexAt。
//
// ★ 这里曾经有一份自己的二分实现（只取「最后一个 t<=cur」，不回退同戳分组）,
//   与桌面歌词窗口的 lyricIndexAt（会回退到分组首行）行为不一致。
//   双语歌词里原文行与拼音/翻译行时间戳相同,于是同一时刻:
//     播放页 → 停在拼音行（拼音行被逐字填色,原文整行不亮）
//     桌面歌词 → 停在原文行
//   用户报的「双语歌词逐字有问题（播放页/桌面的都有问题）」就是这个。
//   现在两端共用同一条规则,避免再次分叉 —— 别再在组件里重新实现一遍。
const currentLyricIndex = currentLyricIndexAt;

// 卡拉OK式当前行:逐字按播放进度填色。已唱字全亮,正在唱的字按时间比例渐变填充,
// 未唱字暗。无字级时间戳(words=null)则整行高亮。
//
// 填色靠移动 background-position(见 index.css .karaoke-word),而不是每次改渐变断点:
// 进度只有 timeupdate 的 4Hz,直接改断点会一格一格跳;位置属性可以过渡,
// 配一个与上报间隔等长的 linear 过渡,填色就是连续扫过去的。
const KaraokeLine = ({ line, cur }) => {
  if (!line.words) {
    return <span className="text-primary">{line.text}</span>;
  }
  return (
    <span className="inline">
      {line.words.map((w, i) => (
        <span
          key={i}
          className="karaoke-word"
          style={{ backgroundPosition: `${100 - karaokeFillPercent(w, cur)}% 0` }}
        >
          {w.s}
        </span>
      ))}
    </span>
  );
};

// 播放/暂停图标:换图标时重新挂载,触发 .fluent-icon-swap 的缩放淡入(原来是硬切)。
const PlayPauseIcon = ({ paused, size }) => (
  <span key={paused ? 'play' : 'pause'} className="fluent-icon-swap inline-flex">
    {paused ? <Play size={size} fill="currentColor" /> : <Pause size={size} fill="currentColor" />}
  </span>
);

// 副歌标记:进度条上的一根可点小竖条,点击跳到副歌起点。
//
// 为什么必须是 <button> 而不是装饰性 div:它本身就是可交互控件,键盘/读屏也要能触达,
// 所以带 aria-label + title(两者都写:title 给鼠标悬停提示,aria-label 给读屏)。
// 为什么外层比视觉条大这么多:进度条只有十几像素高,一个 2px 宽的标记几乎点不中;
// 外层靠 -inset-y-3 把可点高度撑到接近 44px 的触控下限,内部才画细标记。
// pointer-events 只落在外层按钮上,细标记本身不拦截事件。
const ChorusMarker = ({ percent, onSeek }) => (
  <button
    type="button"
    onClick={onSeek}
    aria-label="跳到副歌"
    title="跳到副歌"
    className="flex-shrink-0 absolute -inset-y-3 flex w-3 -translate-x-1/2 items-center justify-center"
    style={{ left: `${percent}%` }}
  >
    <span className="h-3 w-0.5 rounded-full bg-primary ring-1 ring-border" />
  </button>
);

// 常驻底部播放器条:封面/标题 + 上/播/下 + 进度条 + 播放模式
export const PlayerBar = () => {
  const {
    nowPlaying, audioRef, notice, isPaused, mode,
    next, prev, togglePlay, seek, handleError, handleEnded, handlePlay, handlePlaying, handlePause, handleBufferEvent,
    cycleMode,
    volume, setVolume, muted, toggleMute,
    queue, playFromQueue,
    sleepTimer, sleepRemainingMs, sleepStopAfterTrack,
    startSleepTimer, cancelSleepTimer, setSleepStopAfterTrack,
    cachedCoverUrl,
    usesNativePlayback,
    handleTimeUpdate, handleLoadedMetadata,
    scrubHandlers,
    readLyricsPosition,
    readLyricsProgress,
  } = usePlayer();
  // 进度单独订阅(4Hz)。PlayerBar 本来就要随进度刷新进度条/时间/歌词,
  // 所以这里读它不会带来额外重渲染;而页面级组件读不到它,就不会被拖下水。
  const { progress } = usePlayerProgress();

  const [queueOpen, setQueueOpen] = useState(false);
  // 队列面板(桌面 popover / 移动全屏覆盖层)也要能被返回键收掉。
  // 它比播放页更晚入栈,所以返回键会**先收队列再收播放页**,符合视觉层级。
  useBackLayer({
    active: queueOpen,
    name: 'player-queue',
    onBack: () => { setQueueOpen(false); },
  });
  const [expanded, setExpanded] = useState(false); // 点击迷你条/底栏封面展开全屏播放页

  // ===== 桌面歌词开关（播放条那颗按钮）=====
  //
  // 复刻旧 PrismQML 的 PlayerBar 按钮（PlayerBar.qml:196-207）：
  //   style: lyricsVisible ? style_primary : style_transparent   // 开着才高亮
  //   toolTipText: lyricsVisible ? "隐藏桌面歌词" : "显示桌面歌词"
  //   onClicked: DesktopState.toggleLyricsVisible()
  //
  // ★ 这里**必须真的开关歌词**，不能只是跳到设置页。
  //   曾经这个按钮的 aria-label 写着「桌面歌词」、图标是字幕，点下去却只
  //   `pushRouteEntry('settings')` —— 用户点它期待开关，结果什么都没发生。
  //
  // 真相源在壳侧（desktop-lyrics-settings.json）：这里只镜像状态并经 IPC 改。
  // 浏览器里没有原生歌词窗，`getLyricsSettings()` 返回 null，按钮自然不显示。
  const [lyricsVisible, setLyricsVisible] = useState(false);
  // 锁定（= 鼠标穿透）。用户实测「锁定之后要去设置页面好麻烦，能不能在播放条这里弹出选项」。
  // 真相源同样在壳侧；这里只镜像 + 经 IPC 改。
  const [lyricsLocked, setLyricsLocked] = useState(false);
  // 播放条那颗歌词按钮的弹窗（不用去设置页就能开关/锁定/跳设置）。
  const [lyricsMenuOpen, setLyricsMenuOpen] = useState(false);
  const inDesktopShell = isDesktopShell();

  useEffect(() => {
    if (!inDesktopShell) return undefined;
    let cancelled = false;
    getLyricsSettings().then((value) => {
      if (!cancelled && value) {
        setLyricsVisible(Boolean(value.visible));
        setLyricsLocked(Boolean(value.click_through));
      }
    });
    // 跟随壳侧广播：托盘或设置页改了开关，这里也要跟着变。
    return attachLyricsSettingsBridge((payload) => {
      if (payload) {
        setLyricsVisible(Boolean(payload.visible));
        setLyricsLocked(Boolean(payload.click_through));
      }
    });
  }, [inDesktopShell]);

  const toggleLyricsVisible = useCallback(async () => {
    if (!inDesktopShell) return;
    // 先翻转本地态让按钮立刻响应，再以壳侧返回值为准（写盘失败会回滚）。
    const requested = !lyricsVisible;
    setLyricsVisible(requested);
    const updated = await updateLyricsSettings({ visible: requested });
    if (updated) {
      setLyricsVisible(Boolean(updated.visible));
      setLyricsLocked(Boolean(updated.click_through));
    } else {
      // 保存失败：回读真实状态，不让按钮停在错误的高亮上。
      const fresh = await getLyricsSettings();
      setLyricsVisible(Boolean(fresh?.visible));
      setLyricsLocked(Boolean(fresh?.click_through));
    }
  }, [inDesktopShell, lyricsVisible]);

  /** 弹窗里的「锁定」开关。同样乐观更新 + 失败回读。 */
  const toggleLyricsLocked = useCallback(async () => {
    if (!inDesktopShell) return;
    const requested = !lyricsLocked;
    setLyricsLocked(requested);
    const updated = await updateLyricsSettings({ click_through: requested });
    if (updated) {
      setLyricsVisible(Boolean(updated.visible));
      setLyricsLocked(Boolean(updated.click_through));
    } else {
      const fresh = await getLyricsSettings();
      setLyricsVisible(Boolean(fresh?.visible));
      setLyricsLocked(Boolean(fresh?.click_through));
    }
  }, [inDesktopShell, lyricsLocked]);

  // 弹窗打开时把返回键/点击外部都接住（与队列 popover 同一套模式）。
  useBackLayer({
    active: lyricsMenuOpen,
    name: 'lyrics-menu',
    onBack: () => { setLyricsMenuOpen(false); },
  });

  // ===== 播放舞台的色板两档「可切换」偏好(2026-11 重做)=====
  // 色板两档(immersive 沉浸暗场 / theme 跟随主题)。规则与兜底全在 playerStage.mjs
  // (有 Node 契约测试),这里只持有状态并负责落盘。
  //
  // ★ 布局三档(沉浸 / 歌词 / 封面)已于 2026-11 移除 —— 用户圈出顶栏那两颗
  //   并明确要求「播放页移除红框的这俩样式」,选择「只留沉浸一档」。现在桌面舞台
  //   恒定是沉浸档(整屏封面 + 右侧歌词面板),不再有 stageLayout 状态。
  const [stageTone, setStageTone] = useState(() => readStageTone(safeStorage()));
  // 切换即落盘(按设备)。写失败不影响当前会话 —— 见 persistStagePref 的 ignore-on-purpose。
  const toggleStageTone = useCallback(() => {
    setStageTone((prev) => {
      const value = stageToneNext(prev);
      persistStagePref(safeStorage(), STAGE_TONE_KEY, value);
      return value;
    });
  }, []);
  const [closing, setClosing] = useState(false); // 展开页收起动画中
  // 移动端全屏页的「封面 ↔ 歌词」隐式切换。
  // 2026-11 重做后**只有桌面端**改成了显式舞台,移动端刻意保持原样(用户明确要求),
  // 所以这个状态仍然只服务 .lg:hidden 那套。
  const [showLyric, setShowLyric] = useState(false);
  const [lrc, setLrc] = useState([]); // 解析后的同步歌词
  const curKey = nowPlaying ? `${nowPlaying.source}-${nowPlaying.id}` : '';
  const { offline } = useAuth();
  // 音质徽章要读服务器磁盘副本记录(见下面 qualityBadge)。这里单独取一次:
  // PlayerBar 是独立组件,Provider 里那份 downloadedCopy 不在它的作用域内。
  const { downloadedCopy } = useServerDownloads();
  const coverUrl = cachedCoverUrl || (!offline && nowPlaying?.cover ? coverProxyUrl(nowPlaying) : '');
  // ★ 播放页专用高分辨率封面（2026-11，修「专辑模糊」）：
  //   列表/播放条的缩略图用 300×300 足够（还省流量），
  //   但播放页把封面按**高度铺满整屏**（background-size: auto 100%，860px 高）——
  //   300px 拉伸 2.87 倍必糊。实测 QQ 源同一 ID 支持 800×800（181KB），
  //   所以只在这个大尺寸场景请求高分辨率档。其它源的 URL 结构不同，
  //   upgradeCoverUrl 内部只动 gtimg 的 R<数字>x<数字>M000 段，其它原样返回。
  const coverUrlHd = (() => {
    if (!nowPlaying?.cover || offline) return coverUrl;
    const hd = coverProxyUrl(nowPlaying, { size: 800 });
    return hd || coverUrl;
  })();

  // 副歌标记位置:从歌曲 extra 派生,不额外存 state。
  // 为什么用 useMemo 而不是每次渲染现算:progress 每帧都在变(时间更新),PlayerBar 会跟着重渲染;
  // 而副歌区间只跟"当前是哪首歌 + 音频真实时长"有关,没必要每帧重新解析 extra。
  // 真实时长优先取 progress.dur(音频加载后才准),拿不到才退回歌曲元数据 duration。
  const chorusDurationSec = Number(progress.dur) > 0 ? Number(progress.dur) : Number(nowPlaying?.duration || 0);
  const chorusRange = useMemo(
    () => parseChorusRange(nowPlaying?.extra, chorusDurationSec),
    // curKey 不必列:它就是 nowPlaying 的派生 key,nowPlaying 变时 curKey 必变,
    // 多列一个只会多一层误判(换歌但内容相同也会重算)。
    [nowPlaying, chorusDurationSec],
  );
  const chorusPercentValue = chorusPercent(chorusRange, chorusDurationSec);
  // 没有可信副歌数据(或时长未知算不出位置)时一律不渲染标记,不做空壳。
  const showChorusMarker = chorusRange != null && chorusPercentValue != null;
  const seekToChorus = useCallback(() => {
    if (chorusRange) seek(chorusRange.start);
  }, [chorusRange, seek]);

  // 音质徽章(网易云右侧那个「极高」的位置)。
  //
  // ★ 只展示、不编造:三级可信度全在 utils/quality.js 里排好序 ——
  //   验活结果 > 服务器磁盘副本 > 歌曲记录。三处都没有就**不显示**,
  //   绝不用"标准"这种没信息量的词占位(那等于给用户一个假结论)。
  // 这里的验活结果拿不到(播放条没有 useLiveCheck 的实例),所以走后两级;
  // 服务器副本优先,因为它来自真实落盘文件的 ext/size_bytes。
  const qualityBadge = useMemo(
    () => resolveQuality(null, downloadedCopy(nowPlaying), nowPlaying),
    // curKey 同上:是 nowPlaying 的派生值,不必单列。
    [nowPlaying, downloadedCopy],
  );

  // 收藏状态:当前歌切换时查询;点心形切换并乐观更新。
  //
  // 三方同步:收藏是**同一件事**,但界面里有三处呈现 —— 行内的心形、这里(播放条/播放页)、
  // 以及「我喜欢」歌单列表。谁改都必须广播(publishFavoriteChange),否则另外两处不知情:
  // 播放条取消收藏后列表里那首还在、列表里取消后播放条的心还亮着。此前正是各自为政。
  const [favorited, setFavorited] = useState(false);
  const { user } = useAuth();
  const favUserId = user?.id || 0;
  // 心形弹跳只在**用户亲手点亮**时播放:用计数器做 key 让图标重新挂载。
  // 不能直接按 favorited 加类 —— 那样每次换到一首已收藏的歌、或打开播放页,都会无故跳一下。
  const [favPulse, setFavPulse] = useState(0);
  useEffect(() => {
    setFavPulse(0);
    if (!nowPlaying || offline) { setFavorited(false); return undefined; }

    // 别的入口(列表心形/歌单页「取消喜欢」)改了当前这首歌 → 这里立刻跟上。
    const unsubscribe = onFavoriteChange((detail) => {
      if (!nowPlaying || detail.userId !== String(favUserId)) return;
      if (detail.song?.source !== nowPlaying.source || detail.song?.id !== nowPlaying.id) return;
      setFavorited(!!detail.favorited);
    });

    const cached = readFavoriteStatus(nowPlaying, favUserId);
    if (cached != null) { setFavorited(cached); return unsubscribe; }

    let cancelled = false;
    // 与 SongRow 同一条纪律:响应晚于用户亲手切换就必须丢弃,否则陈旧结论把心又点亮。
    const seqAtRequest = favoriteChangeSequence(nowPlaying, favUserId);
    getFavoriteStatus(nowPlaying).then((f) => {
      if (cancelled || favoriteChangeSequence(nowPlaying, favUserId) !== seqAtRequest) return;
      publishFavoriteChange({ song: nowPlaying, userId: favUserId, favorited: f });
      setFavorited(f);
    }).catch(() => {});
    return () => { cancelled = true; unsubscribe(); };
  }, [curKey, nowPlaying, offline, favUserId]);

  const onToggleFavorite = async () => {
    if (!nowPlaying || offline) return;
    const prev = favorited;
    const optimistic = !prev;
    setFavorited(optimistic); // 乐观更新
    if (!prev) setFavPulse((n) => n + 1);
    publishFavoriteChange({ song: nowPlaying, userId: favUserId, favorited: optimistic });
    try {
      const f = await toggleFavorite(nowPlaying);
      setFavorited(f);
      publishFavoriteChange({ song: nowPlaying, userId: favUserId, favorited: f });
      // 收藏(加入「我喜欢」)时后台静默下载到 NAS,与"加歌单即下载"一致;取消收藏不下载。
      // 服务器上已有的副本不再重下(2026-12-12 实测:已命中 server-copy 的歌
      // 收藏后仍重拉 18MB、耗时 22.9 秒,与切歌卡顿重合)。
      if (f && favoriteNeedsServerSave(nowPlaying, downloadedCopy)) saveToServer(nowPlaying).catch(() => {});
    } catch {
      setFavorited(prev); // 失败回滚
      // 回滚也必须广播:列表已按乐观结果把歌摘掉了,不还回去就变成了"歌被吞了"。
      publishFavoriteChange({ song: nowPlaying, userId: favUserId, favorited: prev });
    }
  };

  const expandedRef = useRef(false);
  useEffect(() => { expandedRef.current = expanded; }, [expanded]);

  // 收起播放页(带动画)。历史条目现在由统一的返回栈管理(backNavigation.js),
  // 这里不再自己 pushState/back —— 旧写法与其它弹层各管各的,必然互相顶掉。
  // 收起时长与 CSS 的对应关系见 playerSheetMotion.mjs 的 SHEET_EXIT_MS。
  // reduced-motion 下直接卸载:动画已被压成 1ms,再等 260ms 只是让一块看不见的层多拦一会儿点击。
  const collapseTimerRef = useRef(null);
  const collapseExpanded = useCallback(() => {
    if (!expandedRef.current) return; // 已在收起中:重复触发(双击收起/返回键连按)不再排第二个定时器
    expandedRef.current = false;
    // 播放页里开着的队列层必须一起收:底栏那个 popover 与舞台共用同一个 queueOpen,
    // 不清掉的话收起瞬间会从底栏"冒"出一个队列浮层。
    setQueueOpen(false);
    const delay = sheetExitDelay(prefersReducedMotion());
    if (delay === 0) {
      setExpanded(false);
      setClosing(false);
      return;
    }
    setClosing(true);
    collapseTimerRef.current = setTimeout(() => {
      collapseTimerRef.current = null;
      setExpanded(false);
      setClosing(false);
    }, delay);
  }, []);
  useEffect(() => () => { if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current); }, []);

  // 展开播放页:只改状态,历史哨兵由返回栈统一维护。
  const openExpanded = useCallback(() => {
    // 收起动画还没播完就又展开:取消待卸载的定时器,否则它会在展开后把播放页关掉。
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    expandedRef.current = true;
    setClosing(false);
    setExpanded(true);
  }, []);

  // 返回键:播放页展开时先收播放页(不退站/不退 App)。
  // 队列覆盖层挂在播放页之上,由它自己注册的更晚入栈 → 返回键会先收队列。
  useBackLayer({
    active: expanded,
    name: 'player-sheet',
    onBack: () => { collapseExpanded(); },
  });

  // 当前歌变化时拉取并解析歌词。桌面底栏和展开播放页共用同一份结果。
  useEffect(() => {
    if (!nowPlaying || offline) {
      setLrc([]);
      return;
    }
    let cancelled = false;
    const cached = lyricCache.get(curKey);
    if (hasUsableLyrics(cached)) {
      setLrc(cached);
      return () => { cancelled = true; };
    }
    setLrc([]);
    getLyric(nowPlaying)
      .then((text) => {
        // ★ 必须剥掉「暂无歌词」这类占位行（用户截图报「一半着色一半没有」）。
        //   平台没歌词时会返回 `[00:00.00]暂无歌词`，它带合法时间戳，
        //   混进数组后会被当普通歌词渲染并算出进度 → 四个字一半粉一半白。
        //   剥掉后数组为空，桌面歌词窗按"无歌词"回退显示歌名/歌手名。
        const parsed = stripPlaceholderLyrics(parseLRC(text));
        // 旧请求可能在切歌后才返回，不能覆盖新歌状态或污染同 key 缓存。
        if (cancelled) return;
        if (hasUsableLyrics(parsed)) lyricCache.set(curKey, parsed);
        setLrc(parsed);
      })
      .catch(() => { if (!cancelled) setLrc([]); });
    return () => { cancelled = true; };
  }, [curKey, nowPlaying, offline]);

  const lyricIdx = currentLyricIndex(lrc, progress.cur);
  const activeLyricLine = lyricIdx >= 0 ? lrc[lyricIdx] : null;
  const miniLyricText = activeLyricLine?.text || '';
  const artistSourceText = nowPlaying ? `${nowPlaying.artist}${nowPlaying.source ? ` · ${songSourceText(nowPlaying)}` : ''}` : '';

  // 桌面壳：把当前歌词状态推给本机歌词窗（壳内直连，不需要配对）。
  //
  // ★ 位置很关键（踩过）：这两个 effect 必须在 `lrc` / `lyricIdx` **定义之后**，
  //   早期版本误放在它们之前，`const` 处于暂时性死区（TDZ），
  //   结果是整个播放器渲染直接抛 `lrc is not defined`，界面白屏。
  //   移动这两个 effect 时请确认 `lrc` 与 `lyricIdx` 已在作用域内。
  //
  // ★★ 位置必须现取，不能复用闭包里的 `progress.cur`（2026-11-28 用户报
  //   「桌面歌词逐字歌词行首会回弹一下」）：
  //   `progress.cur` 是 timeupdate 的**采样值**，最多滞后 250ms。歌词窗那边
  //   `effectivePosition() = position + (now - receivedAt)` 一直在外推，
  //   一旦收到比自己外推位置更旧的锚点，就会把播放位置**往回拨** →
  //   逐字填色后退，行首那一下最明显。
  //   离线重放真实 overlay.js 实测：120s / 12 行里填色回退 12 次、
  //   平均退 0.053（约 0.7 个字宽）；每次倒退 250ms，7 次落在行首 600ms 内。
  //   所以两条推送都走 `liveLyricsPosition()`，它同时处理了
  //   「跳转未追上」与「拖动中只认拇指」两种情况（否则会把刚拖到的位置报回去）。
  //
  // 浏览器里 pushLyricsState 直接返回 false，不产生任何副作用。

  // 歌词推送只需要的两个「最新值」ref。
  //
  // ★ 进度包是**自调度**的（见下），effect 依赖被刻意收窄；闭包捕获 state 会
  //   永久停在启动那一刻的值，所以周期任务一律读 ref。
  //   位置不在这里算 —— 交给 Provider 的 readLyricsPosition()，因为
  //   `resumeRef`（跳转目标）与 `scrubRef`（拖动仲裁）只有 Provider 持有。
  const lyricIdxSnapshotRef = useRef(lyricIdx);
  useEffect(() => { lyricIdxSnapshotRef.current = lyricIdx; }, [lyricIdx]);

  useEffect(() => {
    if (!isDesktopShell()) return;
    const trackMessage = desktopLyricsTrackMessage({
      track: nowPlaying,
      lines: lrc,
      position: readLyricsPosition(),
      duration: progress.dur,
      paused: isPaused,
      currentIndex: lyricIdx,
    });
    pushLyricsState(trackMessage).catch(() => {});
    // 切歌/歌词变化才推整包;进度由下面那个自调度定时器推。
    // 有意不列 progress/isPaused:它们 4Hz 变化,列进来会让"推送整包"每秒跑 4 次,
    // 而整包含全部歌词行(可达上百行),IPC 与序列化都白烧。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上:进度走独立定时器,此处只推整包
  }, [nowPlaying?.id, nowPlaying?.source, lrc, lyricIdx, readLyricsPosition]);

  // 进度包：**自调度** setTimeout，而不是 setInterval + 依赖数组。
  //
  // ★★ 为什么不再用 setInterval（同一次「行首回弹」的另一半原因）：
  //   原实现的 effect 依赖 `[isPaused, lyricIdx, progress.cur, progress.dur]`，
  //   而 `progress.cur` 来自 timeupdate（约 4Hz / 250ms）。于是每隔 ≤250ms 就
  //   clearInterval + 重新 setInterval —— **定时器永远等不到 250ms 后的那次触发**。
  //   离线实测：50s 播放只发出 2 个 progress 包、却有 10 个整包。
  //   结果歌词窗几乎只能靠"行首整包"改锚点，锚点稀疏又带随机滞后，漂移无从纠正。
  //
  // 现在 effect 只负责「起停」，节奏由每次推送后自己排下一次；位置永远是
  // 现取的实时值，因此即便某次被节流，下一次锚点也是准的。
  useEffect(() => {
    if (!isDesktopShell()) return undefined;
    let timer = 0;
    let disposed = false;
    let lastSentAt = 0;

    const schedule = () => {
      if (disposed) return;
      const delay = nextLyricsProgressDelay({
        intervalMs: LYRICS_PROGRESS_INTERVAL_MS,
        elapsedMs: lastSentAt ? performance.now() - lastSentAt : 0,
      });
      timer = window.setTimeout(pushOnce, delay);
    };

    const pushOnce = () => {
      if (disposed) return;
      lastSentAt = performance.now();
      const snapshot = readLyricsProgress();
      const message = desktopLyricsProgressMessage({
        position: readLyricsPosition(),
        duration: snapshot.progress.dur,
        paused: snapshot.paused,
        currentIndex: lyricIdxSnapshotRef.current,
      });
      pushLyricsState(message).catch(() => {});
      schedule();
    };

    schedule();
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
    };
    // 只在"有没有歌/是不是壳内"变化时重启：其他状态一律读 ref/回调，
    // 所以这里**不需要** progress/isPaused/lyricIdx 做依赖 —— 那正是原来的 bug。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上:节奏自调度,状态读 ref
  }, [nowPlaying?.id, nowPlaying?.source, readLyricsPosition]);


  // 歌词自动滚动:当前行变化时滚到视图中央。
  // 平滑还是瞬移由 lyricScrollBehavior 决定(刚出现/换歌瞬移,同一首里逐行才平滑)。
  // 快照里的 key 带上歌词行数:换歌时歌词是先清空、异步拉回再填上的,
  // 只比歌曲 key 的话"填上"那一刻会被当成同一首里的逐行推进,从第一行一路滑到当前行。
  const lyricSnapshotKey = `${curKey}#${lrc.length}`;
  // 两端各自的"歌词区是否可见"判据不同,所以两个快照必须分开算:
  //   · 移动端:仍走 showLyric 隐式开关(封面 ↔ 歌词),保持重做前的原样;
  //   · 桌面端:沉浸档恒定有右侧歌词面板,所以等于"展开页开着"。
  // 共用一份快照会让"从隐藏端切到可见端"被误判成同一首歌里的逐行推进,
  // 于是从第一行一路平滑滑到当前行。
  const mobileLyricsVisible = expanded && showLyric;
  const desktopLyricsVisible = expanded;
  const activeLyricRef = useRef(null);
  const mobileLyricSnapRef = useRef(null);
  useEffect(() => {
    const snap = { songKey: lyricSnapshotKey, visible: mobileLyricsVisible };
    const behavior = lyricScrollBehavior(mobileLyricSnapRef.current, snap);
    mobileLyricSnapRef.current = snap;
    if (behavior && activeLyricRef.current) {
      activeLyricRef.current.scrollIntoView({ behavior, block: 'center' });
    }
  }, [lyricIdx, mobileLyricsVisible, lyricSnapshotKey]);

  // 桌面舞台的歌词区(同一套规则,独立 ref + 独立快照)。
  const desktopLyricRef = useRef(null);
  const desktopLyricSnapRef = useRef(null);
  useEffect(() => {
    const snap = { songKey: lyricSnapshotKey, visible: desktopLyricsVisible };
    const behavior = lyricScrollBehavior(desktopLyricSnapRef.current, snap);
    desktopLyricSnapRef.current = snap;
    if (behavior && desktopLyricRef.current) {
      desktopLyricRef.current.scrollIntoView({ behavior, block: 'center' });
    }
  }, [lyricIdx, desktopLyricsVisible, lyricSnapshotKey]);

  // ===== 移动迷你条:左右滑动切歌 =====
  // 规则(阈值、方向、轴锁定)全在 playerMiniSwipe.mjs,这里只做事件接线与动画状态。
  //
  // 动画三段:
  //   drag   拖动中,内容跟手(无过渡);
  //   settle 松手未达阈值 → 带过渡弹回原位;
  //   hold   达阈值 → 内容停在滑出方向,同时切歌;新歌挂载时按方向滑入(miniEnterKind)。
  // startPlay 会同步更新 nowPlaying(见 playerPlayback.beginPlaybackTransition),
  // 所以 hold 通常只持续一帧;切不动(队列只有一首等)时由兜底定时器弹回。
  const [miniDrag, setMiniDrag] = useState({ x: 0, phase: 'idle', key: '' });
  const miniGestureRef = useRef(null);
  const miniSuppressClickRef = useRef(false);
  const miniPendingSwipeRef = useRef(null);
  const miniHoldTimerRef = useRef(null);

  // 当前曲目变化时决定入场动画。在渲染期同步算出(而不是 effect),否则新歌会先无动画地闪一帧。
  const miniEnterRef = useRef({ key: curKey, kind: 'none' });
  if (miniEnterRef.current.key !== curKey) {
    const prevKey = miniEnterRef.current.key;
    const kind = prevKey ? miniEnterKind(miniPendingSwipeRef.current, prevKey, Date.now()) : 'none';
    miniPendingSwipeRef.current = null;
    miniEnterRef.current = { key: curKey, kind };
  }
  const miniEnterKindValue = miniEnterRef.current.kind;

  // 换歌后回到原位(入场动画的 fill-mode 会盖住这一帧的 transform,不会闪)
  useEffect(() => {
    if (miniHoldTimerRef.current) {
      clearTimeout(miniHoldTimerRef.current);
      miniHoldTimerRef.current = null;
    }
    setMiniDrag({ x: 0, phase: 'idle', key: '' });
  }, [curKey]);
  useEffect(() => () => { if (miniHoldTimerRef.current) clearTimeout(miniHoldTimerRef.current); }, []);

  const onMiniPointerDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    miniSuppressClickRef.current = false;
    miniGestureRef.current = {
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      t0: performance.now(),
      axis: null,
      width: e.currentTarget.clientWidth || 1,
    };
  };
  const onMiniPointerMove = (e) => {
    const g = miniGestureRef.current;
    if (!g || g.id !== e.pointerId) return;
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;
    if (!g.axis) {
      g.axis = lockSwipeAxis(dx, dy);
      if (!g.axis) return;
      if (g.axis === 'y') { miniGestureRef.current = null; return; }
      miniSuppressClickRef.current = true;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 指针已释放,忽略 */ }
    }
    setMiniDrag({ x: dragOffset(dx, g.width), phase: 'drag', key: curKey });
  };
  const endMiniGesture = (e, cancelled) => {
    const g = miniGestureRef.current;
    miniGestureRef.current = null;
    if (!g || g.id !== e.pointerId || g.axis !== 'x') return;
    const dx = e.clientX - g.x0;
    // 队列只有一首时"切歌"只会重播本曲,不如弹回 —— 用户能明白"没有下一首了"
    const swipe = cancelled || queue.length <= 1
      ? null
      : resolveSwipe({ dx, elapsedMs: performance.now() - g.t0, width: g.width });
    if (!swipe) {
      setMiniDrag({ x: 0, phase: 'settle', key: curKey });
      return;
    }
    const fromKey = curKey;
    miniPendingSwipeRef.current = { fromKey, direction: swipe, at: Date.now() };
    setMiniDrag({ x: swipe === 'next' ? -g.width : g.width, phase: 'hold', key: fromKey });
    if (swipe === 'next') next(); else prev();
    // 兜底:正常情况下上面的 [curKey] effect 早已复位;没换成(pickNext 返回空)才会走到这里
    miniHoldTimerRef.current = setTimeout(() => {
      miniHoldTimerRef.current = null;
      if (miniEnterRef.current.key === fromKey) {
        miniPendingSwipeRef.current = null;
        setMiniDrag({ x: 0, phase: 'settle', key: fromKey });
      }
    }, 350);
  };
  const miniSwipeHandlers = {
    onPointerDown: onMiniPointerDown,
    onPointerMove: onMiniPointerMove,
    onPointerUp: (e) => endMiniGesture(e, false),
    onPointerCancel: (e) => endMiniGesture(e, true),
    // 拖动过就不再是点击:吞掉松手后浏览器补发的 click,否则会顺带展开播放页
    onClickCapture: (e) => {
      if (miniSuppressClickRef.current) {
        miniSuppressClickRef.current = false;
        e.preventDefault();
        e.stopPropagation();
      }
    },
  };
  // 拖动状态只对它所属的那首歌有效:换歌后的第一帧 effect 还没跑,
  // 若沿用上一首的 hold(opacity 0),新歌会隐身一帧再出现。
  const miniPhase = miniDrag.key === curKey ? miniDrag.phase : 'idle';
  const miniTrackStyle = miniPhase === 'idle' ? undefined : {
    transform: `translate3d(${miniDrag.x}px, 0, 0)`,
    opacity: miniPhase === 'hold' ? 0 : Math.max(0.35, 1 - Math.abs(miniDrag.x) / 220),
  };
  const miniTrackClass = [
    'mini-track',
    miniPhase === 'settle' || miniPhase === 'hold' ? 'mini-track--settle' : '',
    miniPhase === 'idle' && miniEnterKindValue !== 'none' ? `mini-track-enter-${miniEnterKindValue}` : '',
  ].join(' ');

  // 播放模式图标(自定义 SVG,圆角风格统一):顺序/列表循环/单曲循环/随机
  const modeIcon = <PlayModeIcon mode={mode} size={20} />;

  // 音量图标/百分比/滚轮一律由 VolumeControl 内部处理
  // (档位规则见 contexts/playerVolumeControl.js 的 volumeIconTier)。

  const sleepTimerControlProps = {
    active: Boolean(sleepTimer),
    pendingEndOfTrack: Boolean(sleepTimer?.pendingEndOfTrack),
    remainingMs: sleepRemainingMs,
    stopAfterTrack: sleepStopAfterTrack,
    onStopAfterTrackChange: setSleepStopAfterTrack,
    onStart: startSleepTimer,
    onCancel: cancelSleepTimer,
  };

  return (
    <>
      {/* ===== 桌面端:完整播放条(原样) ===== */}
      <div className="hidden lg:block fixed bottom-0 left-0 right-0 bg-card border-t border-border px-3 py-2 z-bar surface-dock"
        style={{ display: nowPlaying ? undefined : 'none' }}>
        <div className="max-w-6xl mx-auto">
          {notice && <p className="text-xs text-primary font-medium mb-1">{notice}</p>}
          <div className="flex items-center gap-3">
            {/* 左:封面 + 标题/歌手(点击展开全屏播放页)
                宽度在 md 档用 26%, lg 再放宽: 768~1024px 之间若固定 26%,
                右侧 7 个控件(上/下一首、播放、模式、睡眠、桌面歌词、进度、音量、队列)
                放不下会被压缩换行。 */}
            <button onClick={openExpanded}
              className="flex items-center gap-3 min-w-0 text-left group md:w-[22%] lg:w-[26%] flex-shrink-0"
              title="展开播放页" aria-label="展开播放页">
              {coverUrl
                ? <img src={coverUrl} alt="" className="w-12 h-12 rounded-control object-cover flex-shrink-0 shadow transition-transform group-hover:scale-105" />
                : <div className="w-12 h-12 rounded-control bg-secondary flex items-center justify-center flex-shrink-0"><ListMusic size={20} className="text-muted-foreground" /></div>}
              <div className="min-w-0">
                <p className="truncate font-semibold text-sm group-hover:text-primary transition-colors">{nowPlaying?.name}</p>
                <div className="mt-0.5 h-4 overflow-hidden text-xs text-muted-foreground">
                  {miniLyricText ? (
                    <span key={`${curKey}-${lyricIdx}`} className="player-mini-lyric block whitespace-nowrap text-primary/90">
                      {miniLyricText}
                    </span>
                  ) : (
                    <span className="block truncate">{artistSourceText}</span>
                  )}
                </div>
              </div>
            </button>
            {/* 中:控制按钮
                ★ 全部必须 flex-shrink-0（2026-11 修复「时间被切掉」）：
                  这一行是 flex 容器，只有进度条是 flex-grow。
                  窗口变窄时，浏览器会把**所有**可收缩的子项一起压 ——
                  按钮和右侧时间标签都会被挤扁，实测截图里当前时间
                  显示成「1:2」（本该是 1:23），因为 w-9 被压到不足 30px。

                ★ 统一尺寸（同一批修复）：原来上一首/下一首是**裸图标**（没有盒子）、
                  播放键 40×40、收藏键 44×44 —— 三者高度不齐、图标中心也不在一条线上。
                  现在全部用 `h-11 w-11`（= 44px = --size-touch）的圆形盒子，
                  图标 20px 与 18px 各归其位（主控 20、次控 18），
                  图标中心必然落在同一条基线上。 */}
            <button onClick={prev}
              className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              title="上一首" aria-label="上一首">
              <SkipBack size={20} fill="currentColor" />
            </button>
            <button onClick={togglePlay}
              className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-transform hover:scale-105"
              title="播放/暂停" aria-label="播放/暂停">
              <PlayPauseIcon paused={isPaused} size={20} />
            </button>
            <button onClick={next}
              className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              title="下一首" aria-label="下一首">
              <SkipForward size={20} fill="currentColor" />
            </button>
            <button onClick={cycleMode}
              className={`flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full transition-colors hover:bg-muted ${
                mode === 'order' ? 'text-muted-foreground hover:text-foreground' : 'text-primary'
              }`}
              title={`播放模式:${MODE_LABEL[mode]}`} aria-label="播放模式">
              {modeIcon}
            </button>
            <SleepTimerControl {...sleepTimerControlProps} align="center" />
            {/* 桌面歌词 —— 复刻旧版 PlayerBar.qml:196-207。
                开着时高亮，提示语随状态切换。

                ★ 2026-11 改成**弹出选项面板**（用户实测：
                  「锁定之后要去设置页面好麻烦哦，能不能在播放条这里弹出选项」）：
                  原来点一下只切开关，想「锁定/解锁」必须跑设置页。
                  现在点开弹窗，三件事都在这里：
                    · 显示桌面歌词（开关）
                    · 锁定（= 鼠标穿透）
                    · 桌面歌词设置…（跳设置页，保留原入口）
                  图标本身的 `aria-pressed` 仍反映「是否显示」，
                  但要操作锁定就得先打开这个弹窗。 */}
            {inDesktopShell && (
              <div className="relative flex-shrink-0">
                <button
                  type="button"
                  onClick={() => setLyricsMenuOpen((o) => !o)}
                  aria-label="桌面歌词选项"
                  aria-pressed={lyricsVisible}
                  aria-expanded={lyricsMenuOpen}
                  className={`flex flex-shrink-0 h-11 w-11 items-center justify-center rounded-full transition-colors ${
                    lyricsVisible ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
                  } ${lyricsMenuOpen ? 'bg-secondary' : ''}`}
                  title={lyricsVisible ? '桌面歌词：已显示（可锁定/设置）' : '桌面歌词：已关闭'}
                >
                  <Captions size={18} />
                </button>
                {lyricsMenuOpen && (
                  <>
                    <div className="fixed inset-0 z-bar" onClick={() => setLyricsMenuOpen(false)} />
                    {/* ★ 弹窗定位（2026-11 修「点了没反应」的观感问题）：
                        原来 `bottom-full right-0 mb-3` 会让弹窗从按钮**正上方**
                        向上展开 163px，在 860px 高的窗口里一路顶到歌单列表中间
                        （实测弹窗 y=631，按钮 y=806，中间隔了 175px）——
                        用户视线在按钮上，弹窗出现在远处还压住正文，
                        第一反应就是"点了没反应"。
                        现在改成**贴按钮左侧向上展开**（`right-full mr-2 bottom-0`）：
                        弹窗右边缘贴住按钮左边缘、底部与按钮对齐，
                        视线不用离开按钮，也不遮歌单。 */}
                    <div className="absolute bottom-0 right-full z-popover mr-2 w-64 overflow-hidden app-scroll rounded-lg border border-border bg-card shadow-popover animate-pop-in surface-acrylic">
                      <div className="border-b border-border px-3 py-2 surface-dock">
                        <span className="font-semibold text-sm">桌面歌词</span>
                      </div>
                      {/* 显示开关 */}
                      <button
                        type="button"
                        onClick={toggleLyricsVisible}
                        className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted"
                      >
                        <span className="flex items-center gap-2">
                          <Eye size={16} className="text-muted-foreground" />
                          显示桌面歌词
                        </span>
                        <span className={`text-xs font-medium ${lyricsVisible ? 'text-primary' : 'text-muted-foreground'}`}>
                          {lyricsVisible ? '开' : '关'}
                        </span>
                      </button>
                      {/* 锁定开关 */}
                      <button
                        type="button"
                        onClick={toggleLyricsLocked}
                        className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted"
                      >
                        <span className="flex items-center gap-2">
                          <Lock size={16} className="text-muted-foreground" />
                          <span>
                            锁定
                            <span className="ml-1 text-xs text-muted-foreground">（鼠标穿透）</span>
                          </span>
                        </span>
                        <span className={`text-xs font-medium ${lyricsLocked ? 'text-primary' : 'text-muted-foreground'}`}>
                          {lyricsLocked ? '开' : '关'}
                        </span>
                      </button>
                      <div className="border-t border-border">
                        <button
                          type="button"
                          onClick={() => {
                            setLyricsMenuOpen(false);
                            // ★ 跳设置页必须走 pushRouteEntry + 手动派发 popstate。
                            //   只 `location.hash = 'settings'` 会丢掉历史深度标记（返回键失效）；
                            //   而 pushRouteEntry 只写 history、**不会**触发 App 的路由同步
                            //   （App.js 监听的是 popstate / hashchange，pushState 两者都不派发）。
                            //   所以这里补派一次 popstate，让 setRoute 立刻跟上。
                            pushRouteEntry('settings');
                            window.dispatchEvent(new PopStateEvent('popstate'));
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted"
                        >
                          <Settings size={16} className="text-muted-foreground" />
                          桌面歌词设置…
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
            {/* 右:进度条
                ★ 两个时间标签必须 flex-shrink-0 + 足够宽度：
                  36px（w-9）在 tabular-nums 下刚好放下「1:23」，
                  但一旦被 flex 压缩就会变成「1:2」。
                  加宽到 40px 并把 shrink 关掉，长时长（「10:05」）也放得下。 */}
            <div className="flex items-center gap-2 flex-grow min-w-0">
              <span className="flex-shrink-0 text-xs text-muted-foreground tabular-nums w-10 text-right">{fmtTime(progress.cur)}</span>
              {/* 用 relative 包裹:副歌标记要绝对定位到进度条的真实轨道上,
                  所以 input 与标记必须是同一坐标系的兄弟节点。 */}
              <div className="relative flex-grow min-w-0 flex items-center">
                <input
                  type="range" min={0} max={progress.dur || 0} value={progress.cur || 0} step="0.5"
                  onChange={(e) => seek(Number(e.target.value))}
                  {...scrubHandlers}
                  className="w-full min-w-0 accent-primary cursor-pointer" aria-label="播放进度"
                />
                {showChorusMarker && <ChorusMarker percent={chorusPercentValue} onSeek={seekToChorus} />}
              </div>
              <span className="flex-shrink-0 text-xs text-muted-foreground tabular-nums w-10">{fmtTime(progress.dur)}</span>
            </div>
            {/* 音量: 仅桌面。窄屏(md)隐藏 —— 那里空间不够, 且大多用系统音量。
                2026-11:水平短条 → 悬停弹出的垂直长条 + 滚轮微调(见 VolumeControl.js)。
                点击图标仍然是静音切换,原有肌肉记忆不变。 */}
            <div className="hidden lg:flex items-center flex-shrink-0">
              <VolumeControl
                volume={volume}
                muted={muted}
                onVolumeChange={setVolume}
                onToggleMute={toggleMute}
                iconSize={18}
                openUp
              />
            </div>
            {/* 收藏:放在播放队列左侧(两个都是 44×44 的图标盒,图标中心才会落在同一基线)。
                此前桌面播放条**没有**收藏入口 —— 想在播放时收藏只能去列表行或展开播放页,
                用户实测反馈「播放栏位缺少收藏按钮」。
                在移动端全屏页/迷你条已有同一动作,这里复用同一个 handler,状态经统一广播同步。 */}
            <button
              onClick={onToggleFavorite}
              disabled={offline}
              className={`flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-40 ${favorited ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
              title={offline ? '离线状态无法同步收藏' : favorited ? '取消收藏' : '收藏到「我喜欢」'}
              aria-label={favorited ? '取消收藏' : '收藏'}
              aria-pressed={favorited}
            >
              <span key={favPulse} className={`inline-flex ${favPulse ? 'fluent-heart-pop' : ''}`}>
                <Heart size={18} fill={favorited ? 'currentColor' : 'none'} />
              </span>
            </button>
            {/* 播放队列:音量键右侧。
                这里也必须给 44×44 的盒子:左侧 VolumeControl 的喇叭是 44×44,
                两个盒子同高,图标中心才会落在同一条基线上(此前两者都只有
                图标那么高,实测中心差 2px,看起来「喇叭高了一点点」)。 */}
            <div className="relative flex-shrink-0">
              <button onClick={() => setQueueOpen((o) => !o)}
                className={`flex flex-shrink-0 h-11 w-11 items-center justify-center rounded-full transition-colors ${queueOpen ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                title="播放队列" aria-label="播放队列">
                <ListMusic size={18} />
              </button>
              {queueOpen && (
                <>
                  <div className="fixed inset-0 z-bar" onClick={() => setQueueOpen(false)} />
                  <div className="absolute bottom-full right-0 mb-3 w-80 max-h-96 overflow-y-auto app-scroll bg-card border border-border rounded-lg shadow-popover z-popover animate-pop-in surface-acrylic">
                    <div className="sticky top-0 bg-card border-b border-border px-3 py-2 flex items-center justify-between surface-dock">
                      <span className="font-semibold text-sm">播放队列</span>
                      <span className="text-xs text-muted-foreground">{queue.length} 首</span>
                    </div>
                    {queue.length === 0 ? (
                      <p className="text-sm text-muted-foreground px-3 py-4">队列为空</p>
                    ) : (
                      <div className="py-1">
                        {queue.map((s, i) => {
                          const k = `${s.source}-${s.id}`;
                          const active = k === curKey;
                          return (
                            <button key={`${k}-${i}`} onClick={() => { playFromQueue(s); }}
                              className={`w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors ${active ? 'bg-secondary' : 'hover:bg-secondary/60'}`}>
                              <span className={`w-5 text-right text-xs tabular-nums flex-shrink-0 ${active ? 'text-primary' : 'text-muted-foreground'}`}>
                                {active ? '▶' : i + 1}
                              </span>
                              <div className="min-w-0">
                                <p className={`text-sm truncate ${active ? 'text-primary font-medium' : ''}`}>{s.name}</p>
                                <p className="text-xs text-muted-foreground truncate">{s.artist}{s.source ? ` · ${songSourceText(s)}` : ''}</p>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ===== 移动端:迷你条(封面+名+播放),点击展开全屏播放页 ===== */}
      {nowPlaying && (
      <div className="lg:hidden fixed left-0 right-0 bg-card border-t border-border z-bar surface-dock player-mini-enter"
        style={{
          // ★ 2026-11-26: 改读 token，与 Tab 栏共用同一个高度来源（见 index.css 安全区一节）。
          //   原来写死 3.25rem，与 Sidebar 里的底栏高度是两份独立硬编码。
          bottom: 'calc(var(--mobile-tabbar-h) + var(--safe-bottom))',
          // 横屏刘海：迷你条两端也避开挖孔，竖屏时为 0 无副作用。
          paddingLeft: 'var(--safe-left)',
          paddingRight: 'var(--safe-right)',
        }}>
        {notice && <p className="text-xs text-primary font-medium px-3 pt-1 truncate">{notice}</p>}
        {/* 顶部细进度条:用 scaleX 而不是 width —— 进度每秒更新 4 次,改 width 每次都重排且一格一格跳;
            transform 走合成层,配 250ms linear 过渡连续前进。按曲目 key 重新挂载,换歌时不会从旧进度"倒退"回 0。 */}
        <div className="relative h-0.5 bg-secondary overflow-hidden">
          <div
            key={curKey}
            className="mini-progress-fill h-full w-full bg-primary"
            style={{ transform: `scaleX(${progress.dur ? Math.min(1, Math.max(0, progress.cur / progress.dur)) : 0})` }}
          />
          {/* 这条只有 2px 高,放可点标记必然点不中(还会跟迷你条本身的"点击展开"抢事件),
              所以这里只画一根不可点的视觉指示;点击跳转只在真实进度条上提供。 */}
          {showChorusMarker && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -translate-x-1/2 top-0 h-0.5 w-2 bg-primary ring-1 ring-border"
              style={{ left: `${chorusPercentValue}%` }}
            />
          )}
        </div>
        <div className="flex items-center gap-2 px-3 py-2">
          {/* 封面 + 歌名:点击展开播放页;左右滑动切歌(左滑下一首、右滑上一首)。
              touch-action: pan-y 让竖向滑动仍交给浏览器,横向由我们接管。
              overflow-hidden:滑动中的内容不能压到右侧的收藏/播放按钮上。 */}
          <button
            className="mini-track-hitbox flex min-w-0 flex-grow overflow-hidden text-left"
            style={{ touchAction: 'pan-y' }}
            onClick={openExpanded}
            {...miniSwipeHandlers}
            aria-label="展开播放页(左右滑动切歌)"
          >
            <span key={curKey} className={`${miniTrackClass} flex min-w-0 flex-grow items-center gap-3`} style={miniTrackStyle}>
              {coverUrl
                ? <img src={coverUrl} alt="" draggable={false} className="w-11 h-11 rounded-control object-cover flex-shrink-0 shadow" />
                : <span className="w-11 h-11 rounded-control bg-secondary flex items-center justify-center flex-shrink-0"><ListMusic size={18} className="text-muted-foreground" /></span>}
              <span className="min-w-0 flex-grow">
                <Marquee text={nowPlaying?.name || ''} className="font-semibold text-sm" />
                <span className="block text-muted-foreground text-xs truncate">{nowPlaying?.artist}</span>
              </span>
            </span>
          </button>
          {/* 收藏: 窄屏(<=380px)隐藏收藏按钮 —— 封面 + 3 个 44px 按钮在该宽度下会挤到
              歌名只剩两三个字。收藏仍可在展开的全屏播放页里点。 */}
          <button onClick={onToggleFavorite} disabled={offline} className="hidden min-[381px]:flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full disabled:opacity-50" aria-label="收藏">
            <span key={favPulse} className={`inline-flex ${favPulse ? 'fluent-heart-pop' : ''}`}>
              <Heart size={22} className={favorited ? 'text-primary' : 'text-muted-foreground'} fill={favorited ? 'currentColor' : 'none'} />
            </span>
          </button>
          {/* 播放/暂停 */}
          <button onClick={togglePlay}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-primary text-primary-foreground flex-shrink-0"
            aria-label="播放/暂停">
            <PlayPauseIcon paused={isPaused} size={20} />
          </button>
          {/* 播放列表 */}
          <button onClick={() => { openExpanded(); setQueueOpen(true); }} className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-muted-foreground" aria-label="播放列表">
            <ListMusic size={22} />
          </button>
        </div>
      </div>
      )}

      {/* ===== 移动端:全屏展开播放页(QQ音乐式) ===== */}
      {expanded && nowPlaying && (
        <div className={`lg:hidden fixed inset-0 z-sheet bg-background flex flex-col ${closing ? 'player-sheet-exit' : 'player-sheet-enter'}`}
          style={{
            // ★ 2026-11-26: 改读 --safe-* token（原来直取 env()，在 Android 的
            //   Capacitor 形态下 SystemBars 注入的是 --safe-area-inset-*，
            //   env() 可能恒为 0 → 全屏播放页顶部会被状态栏压住、底部被手势条盖住）。
            //   同时补上左右安全区：横屏时刘海会切掉封面左/右边缘。
            paddingTop: 'var(--safe-top)',
            paddingBottom: 'calc(var(--safe-bottom) + 1rem)',
            paddingLeft: 'var(--safe-left)',
            paddingRight: 'var(--safe-right)',
          }}>
          {/* 顶部:收起 */}
          <div className="flex items-center justify-between px-4 py-3">
            <button onClick={collapseExpanded} className="flex flex-shrink-0 h-11 w-11 items-center justify-center rounded-full text-muted-foreground" aria-label="收起">
              <ChevronDown size={28} />
            </button>
            <span className="text-xs uppercase tracking-wider text-muted-foreground">正在播放</span>
            <span className="w-7" />
          </div>

          {/* 移动端队列覆盖层(展开页内) */}
          {queueOpen && (
            <div className="absolute inset-0 z-sheet bg-background flex flex-col"
              style={{
                // 同上层：走 --safe-* token，并补左右安全区（横屏刘海）。
                paddingTop: 'var(--safe-top)',
                paddingBottom: 'calc(var(--safe-bottom) + 1rem)',
                paddingLeft: 'var(--safe-left)',
                paddingRight: 'var(--safe-right)',
              }}>
              <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                <span className="font-semibold">播放队列 · {queue.length} 首</span>
                <button onClick={() => setQueueOpen(false)} className="flex flex-shrink-0 h-11 w-11 items-center justify-center rounded-full text-muted-foreground" aria-label="关闭队列">
                  <ChevronDown size={26} />
                </button>
              </div>
              <div className="flex-grow overflow-y-auto app-scroll py-1">
                {queue.length === 0 ? (
                  <p className="text-sm text-muted-foreground px-4 py-4">队列为空</p>
                ) : queue.map((s, i) => {
                  const k = `${s.source}-${s.id}`;
                  const active = k === curKey;
                  return (
                    <button key={`${k}-${i}`} onClick={() => { playFromQueue(s); setQueueOpen(false); }}
                      className={`flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors ${active ? 'bg-secondary' : ''}`}>
                      <span className={`w-5 text-right text-xs tabular-nums flex-shrink-0 ${active ? 'text-primary' : 'text-muted-foreground'}`}>{active ? '▶' : i + 1}</span>
                      <div className="min-w-0">
                        <p className={`text-sm truncate ${active ? 'text-primary font-medium' : ''}`}>{s.name}</p>
                        <p className="text-xs text-muted-foreground truncate">{s.artist}{s.source ? ` · ${songSourceText(s)}` : ''}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {/* 中部:黑胶唱片 ↔ 歌词(点击切换) */}
          <div className="flex-grow flex items-center justify-center px-8 min-h-0 overflow-hidden"
            onClick={() => setShowLyric((v) => !v)}>
            {showLyric ? (
              <div className="fade-in w-full h-full max-w-md min-w-0 overflow-y-auto overflow-x-hidden app-scroll py-8 text-center" aria-label="歌词">
                {/* min-w-0: flex 子项默认 min-width:auto,长歌词会把盒子撑宽 → 出现横向滚动条。
                    overflow-x-hidden: 兜底保证歌词区永不横向滚动(只纵向翻)。 */}
                {lrc.length === 0 ? (
                  <p className="text-muted-foreground mt-10">暂无歌词</p>
                ) : (
                  lrc.map((line, i) => (
                    <p key={i}
                      ref={i === lyricIdx ? activeLyricRef : null}
                      data-active={i === lyricIdx ? 'true' : undefined}
                      className="player-lyric-line player-lyric-line--center py-1.5 px-2 text-base leading-relaxed">
                      {i === lyricIdx ? <KaraokeLine line={line} cur={progress.cur} /> : line.text}
                    </p>
                  ))
                )}
              </div>
            ) : (
              <div className="fade-in turntable flex-shrink-0" style={{ width: 'min(78vw, 20rem)', height: 'min(78vw, 20rem)' }}>
                {/* 唱臂:暂停时抬起,播放时落到唱片上 */}
                <div className={`tonearm ${isPaused ? 'up' : 'down'}`}>
                  <div className="tonearm__base" />
                  <div className="tonearm__arm" />
                  <div className="tonearm__head" />
                </div>
                {/* 黑胶唱片 */}
                <div className={`vinyl-wrap vinyl-disc ${isPaused ? 'paused' : ''} w-full h-full`}>
                  {coverUrl
                    ? <img src={coverUrl} alt=""
                        onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                    : <ListMusic size={64} className="text-muted-foreground" />}
                </div>
              </div>
            )}
          </div>
          <p className="text-center text-xs text-muted-foreground/60">{showLyric ? '点击显示封面' : '点击显示歌词'}</p>
          {/* 标题/歌手 + 收藏 */}
          <div className="px-8 mt-3 flex items-center gap-3">
            <div className="min-w-0 flex-grow">
              <p className="text-xl font-bold truncate">{nowPlaying?.name}</p>
              <p className="text-muted-foreground truncate mt-1">{nowPlaying?.artist}{nowPlaying?.source ? ` · ${songSourceText(nowPlaying)}` : ''}</p>
            </div>
            <button onClick={onToggleFavorite} disabled={offline} className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full disabled:opacity-50" aria-label="收藏">
              <span key={favPulse} className={`inline-flex ${favPulse ? 'fluent-heart-pop' : ''}`}>
                <Heart size={28} className={favorited ? 'text-primary' : 'text-muted-foreground'} fill={favorited ? 'currentColor' : 'none'} />
              </span>
            </button>
          </div>
          {/* 进度 */}
          <div className="px-8 mt-5">
            <div className="relative flex items-center">
              <input
                type="range" min={0} max={progress.dur || 0} value={progress.cur || 0} step="0.5"
                onChange={(e) => seek(Number(e.target.value))}
                {...scrubHandlers}
                className="w-full accent-primary cursor-pointer" aria-label="播放进度"
              />
              {showChorusMarker && <ChorusMarker percent={chorusPercentValue} onSeek={seekToChorus} />}
            </div>
            <div className="flex justify-between text-xs text-muted-foreground tabular-nums mt-1">
              <span>{fmtTime(progress.cur)}</span>
              <span>{fmtTime(progress.dur)}</span>
            </div>
          </div>
          {/* 控制按钮 */}
          <div className="flex items-center justify-between px-10 mt-6">
            <button onClick={cycleMode}
              className={`flex flex-shrink-0 h-12 w-12 items-center justify-center rounded-full ${mode === 'order' ? 'text-muted-foreground' : 'text-primary'}`}
              title={`播放模式:${MODE_LABEL[mode]}`} aria-label="播放模式">
              {modeIcon}
            </button>
            <button onClick={prev} className="flex flex-shrink-0 h-12 w-12 items-center justify-center rounded-full text-foreground" aria-label="上一首">
              <SkipBack size={32} fill="currentColor" />
            </button>
            <button onClick={togglePlay}
              className="flex flex-shrink-0 items-center justify-center w-16 h-16 rounded-full bg-primary text-primary-foreground"
              aria-label="播放/暂停">
              <PlayPauseIcon paused={isPaused} size={30} />
            </button>
            <button onClick={next} className="flex flex-shrink-0 h-12 w-12 items-center justify-center rounded-full text-foreground" aria-label="下一首">
              <SkipForward size={32} fill="currentColor" />
            </button>
            <SleepTimerControl
              {...sleepTimerControlProps}
              align="right"
              variant="mobileMenu"
              extraActions={[{
                key: 'queue',
                icon: ListMusic,
                label: '播放队列',
                hint: `${queue.length} 首`,
                onClick: () => setQueueOpen(true),
              }]}
            />
          </div>
        </div>
      )}

      {/* ===== 桌面端:全屏沉浸播放页 =====
           **整屏封面当背景**:左半清晰、右半渐隐,歌词压在渐隐区上,
           底部一条半透明底栏装信息 + 进度 + 全部操作。
           不是"左边一张封面卡片 + 右边一个列表" —— 那样中间会空出一大片,
           完全没有"整张专辑铺满屏幕"的沉浸感。
           ★ 2026-11:原来的「歌词 / 封面」两档切换已按用户要求移除,只剩这一档。 */}
      {expanded && nowPlaying && (
        <div className={`hidden lg:flex player-stage player-stage--${stageTone} player-stage--disc fixed inset-0 z-sheet flex-col ${closing ? 'player-sheet-exit' : 'player-sheet-enter'}`}
          data-stage-tone={stageTone}>
          {/* 整屏封面:这是舞台的**底**,不是装饰。
              同一张图分两层,各司其职(见 CSS):
                · backdrop-fill —— 铺满整屏(cover),压暗后当**接续底色**,
                  保证封面右边缘之外不会突然变成纯黑;
                · backdrop-art  —— **高度完整显示**(auto 100%)、左对齐,
                  正方形封面在 16:9 屏上不再上下被裁(用户:"上面感觉被裁剪了")。
              ⚠ 不加 blur:整屏放大会把几像素的模糊放大成十几像素的糊。
              ★ 2026-11 换用 coverUrlHd:原来这里和列表缩略图共用 300×300 的
                coverUrl,而 backdrop-art 是按高度铺满整屏(860px)——
                300px 被拉伸 2.87 倍,这就是用户报的「专辑模糊」。
                现在只在这个大尺寸场景请求 800×800 档。 */}
          <div className="player-stage__backdrop" aria-hidden="true">
            {coverUrl ? (
              <>
                <div className="player-stage__backdrop-fill" style={{ backgroundImage: `url(${coverUrlHd})` }} />
                <div className="player-stage__backdrop-art" style={{ backgroundImage: `url(${coverUrlHd})` }} />
              </>
            ) : (
              <div className="player-stage__backdrop-empty" />
            )}
            {/* 渐隐方向由布局档位决定(见 CSS):
                沉浸/封面档 = 横向「左清晰 → 右渐隐」;歌词档 = 纵向压暗。 */}
            <div className="player-stage__scrim" />
          </div>

          {/* 顶部:只有收起 + 色板切换,不加任何标签 —— 用户要"信息压缩到底栏" */}
          <div className="player-stage__top">
            <button onClick={collapseExpanded} className="player-stage__back" aria-label="收起">
              <ChevronDown size={26} />
              <span className="text-sm">收起</span>
            </button>
            <div className="player-stage__switches">
              <StageToneToggle tone={stageTone} onToggle={toggleStageTone} />
            </div>
          </div>

          {/* 中部:歌词浮在渐隐区上(沉浸档固定在右侧)。
              这里**不放封面** —— 封面已经在背景里铺满了。 */}
          <div className="player-stage__body">
            <div
              className="player-stage__lyrics player-stage__lyrics--desktop fade-in"
              aria-label="歌词">
              {lrc.length === 0 ? (
                <div className="player-stage__lyrics-empty">
                  <p>暂无歌词</p>
                  <p className="player-stage__lyrics-empty-hint">这首歌没拿到同步歌词，先听一会儿音乐吧</p>
                </div>
              ) : (
                lrc.map((line, i) => (
                  <p key={i}
                    ref={i === lyricIdx ? desktopLyricRef : null}
                    data-active={i === lyricIdx ? 'true' : undefined}
                    className="player-lyric-line py-2 leading-relaxed">
                    {i === lyricIdx ? <KaraokeLine line={line} cur={progress.cur} /> : line.text}
                  </p>
                ))
              )}
            </div>
          </div>

          {/* 底部:网易云式底栏(2026-11 重做)。
              用户给了网易云截图并说「底下这部分按照网易云图2重做」,所以整条按那张图重排:

                ┌──────────────────────────────────────────────────────────┐
                │▓▓▓▓▓▓▓▓▓▓▓▓●▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓│ ← 通栏进度线(贴顶)
                │  [ 00:35 / 03:18 ]  ← 黑底时间胶囊,跟着进度点跑            │
                │  歌名          ♡  ↻  ⏮  ▶  ⏭  ☰        [极高] ＋ 词 🔊 ⋯ │
                │  歌手                                                     │
                └──────────────────────────────────────────────────────────┘

              ★ 与旧版(圆角浮起卡片、三栏 grid、进度在中间)的四点不同,别改回去:
                ① **通栏贴底**:整条横贯屏幕底边、直角、无外边距 —— 不再是浮在封面上的
                   一张圆角卡片(旧版那样看起来像"贴纸",不像"播放条");
                ② **进度线在顶边通栏**:不是中间一段短滑块。它同时是拖拽区与副歌标记的坐标系;
                ③ **时间做成黑底胶囊浮在线下方**,而且**跟着进度点水平移动** —— 这是网易云
                   最有辨识度的一处;左侧固定显示「当前 / 总长」两个值;
                ④ **左信息 / 中控制 / 右工具**三段分布,中间那组居中不动。
                   旧版把收藏/模式/定时/上下首/播放/音量全塞在右侧一坨,既挤又不像播放条。 */}
          <div className="player-stage__dock">
            {/* 顶边:通栏进度线。input 铺满整宽、透明轨道,视觉轨道由 CSS 画在背后,
                这样拖拽热区就是整条(旧版只有中间那一小段可拖,细得难点中)。
                ★ 进度百分比只在这一处算,以 CSS 变量 --rail-progress 往下传:
                  进度点与时间胶囊都读它(CSS 里各自夹取)。写两份会因四舍五入/夹取规则
                  不同而错位 —— 拖动时圆点和胶囊差一点点,肉眼是看得出来的。 */}
            <div className="player-stage__rail"
              style={{ '--rail-progress': `${progress.dur ? Math.min(100, Math.max(0, (progress.cur / progress.dur) * 100)) : 0}%` }}>
              <div className="player-stage__rail-track" aria-hidden="true">
                <div
                  className="player-stage__rail-fill"
                  style={{ transform: `scaleX(${progress.dur ? Math.min(1, Math.max(0, progress.cur / progress.dur)) : 0})` }}
                />
              </div>
              <input
                type="range" min={0} max={progress.dur || 0} value={progress.cur || 0} step="0.5"
                onChange={(e) => seek(Number(e.target.value))}
                {...scrubHandlers}
                className="player-stage__rail-input" aria-label="播放进度"
              />
              {/* 进度点:白圆点,压在线上。pointer-events:none —— 拖动由底下那条 input 接管,
                  圆点若也接事件会和 input 抢 pointerdown,拖起来一顿一顿的。 */}
              <div className="player-stage__rail-knob" aria-hidden="true" />
              {showChorusMarker && <ChorusMarker percent={chorusPercentValue} onSeek={seekToChorus} />}
              {/* 时间胶囊:跟着进度点跑(位置在**线的上方**,见 CSS 注释)。 */}
              <div className="player-stage__time-pill">
                <span className="player-stage__time-pill-cur">{fmtTime(progress.cur)}</span>
                <span className="player-stage__time-pill-sep">/</span>
                <span className="player-stage__time-pill-dur">{fmtTime(progress.dur)}</span>
              </div>
            </div>

            <div className="player-stage__dock-inner">
              {/* 左:歌名 + 歌手/专辑/来源 */}
              <div className="player-stage__now">
                <p className="player-stage__now-title truncate">{nowPlaying?.name}</p>
                <p className="player-stage__now-sub truncate">
                  {nowPlaying?.artist}
                  {nowPlaying?.album ? ` · ${nowPlaying.album}` : ''}
                  {nowPlaying?.source ? ` · ${songSourceText(nowPlaying)}` : ''}
                </p>
              </div>

              {/* 中:播放控制(收藏/模式在左、上下首+播放在右 —— 与网易云图2 同序) */}
              <div className="player-stage__controls player-stage__controls--desktop">
                <button onClick={onToggleFavorite} disabled={offline} className="player-stage__ctrl player-stage__ctrl--icon disabled:opacity-50"
                  aria-label={favorited ? '取消收藏' : '收藏'} aria-pressed={favorited}
                  title={offline ? '离线状态无法同步收藏' : favorited ? '取消收藏' : '收藏'}>
                  <span key={favPulse} className={`inline-flex ${favPulse ? 'fluent-heart-pop' : ''}`}>
                    <Heart size={22} className={favorited ? 'text-primary' : 'text-muted-foreground hover:text-foreground transition-colors'} fill={favorited ? 'currentColor' : 'none'} />
                  </span>
                </button>
                <button onClick={cycleMode}
                  className={`player-stage__ctrl player-stage__ctrl--icon ${mode === 'order' ? 'text-muted-foreground hover:text-foreground' : 'text-primary'} transition-colors`}
                  title={`播放模式:${MODE_LABEL[mode]}`} aria-label="播放模式">{modeIcon}</button>
                <button onClick={prev} className="player-stage__ctrl" aria-label="上一首">
                  <SkipBack size={30} fill="currentColor" />
                </button>
                <button onClick={togglePlay} className="player-stage__play" aria-label="播放/暂停">
                  <PlayPauseIcon paused={isPaused} size={26} />
                </button>
                <button onClick={next} className="player-stage__ctrl" aria-label="下一首">
                  <SkipForward size={30} fill="currentColor" />
                </button>
              </div>

              {/* 右:工具组(音质标签 / 队列 / 歌词 / 音量 / 睡眠定时)。
                  网易云右侧是「极高 / 收藏 / 词 / 音量 / ⋯」—— 这里按同一顺序摆:
                  音质徽章(只读展示)→ 队列 → 桌面歌词 → 音量 → 睡眠定时(等价于那个 ⋯)。 */}
              <div className="player-stage__tools">
                {qualityBadge && (
                  <span className="player-stage__quality" title={qualityBadge.title || '当前音质'}>
                    {qualityBadge.label}
                  </span>
                )}
                <button onClick={() => setQueueOpen((o) => !o)}
                  className={`player-stage__tool ${queueOpen ? 'text-primary' : ''}`}
                  title="播放队列" aria-label="播放队列">
                  <ListMusic size={20} />
                </button>
                {/* 舞台里的队列浮层 —— 必须真的画出来。
                    ★ 这是本次重做补的一个真缺陷:底栏那颗队列按钮早就在(底部播放条那套),
                      但**舞台这段原本没有对应的浮层**,点下去只把 queueOpen 置 true,
                      屏幕上什么都不会出现(外观上像按钮坏了)。
                      结构、样式与底部播放条那份保持一致,位置锚到这颗按钮上方。 */}
                {queueOpen && (
                  <>
                    {/* 点任何地方都收起。用 fixed 全屏透明层而不是 document 监听:
                        舞台是 fixed inset-0 的覆盖层,这里点外部的事件不该穿到下面的页面。 */}
                    <div className="fixed inset-0 z-bar" onClick={() => setQueueOpen(false)} />
                    <div className="player-stage__queue-pop app-scroll">
                      <div className="player-stage__queue-head">
                        <span className="font-semibold text-sm">播放队列</span>
                        <span className="text-xs text-muted-foreground">{queue.length} 首</span>
                      </div>
                      {queue.length === 0 ? (
                        <p className="text-sm text-muted-foreground px-3 py-4">队列为空</p>
                      ) : (
                        <div className="py-1">
                          {queue.map((s, i) => {
                            const k = `${s.source}-${s.id}`;
                            const active = k === curKey;
                            return (
                              <button key={`${k}-${i}`} onClick={() => { playFromQueue(s); }}
                                className={`w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors ${active ? 'bg-secondary' : 'hover:bg-secondary/60'}`}>
                                <span className={`w-5 text-right text-xs tabular-nums flex-shrink-0 ${active ? 'text-primary' : 'text-muted-foreground'}`}>
                                  {active ? '▶' : i + 1}
                                </span>
                                <div className="min-w-0">
                                  <p className={`text-sm truncate ${active ? 'text-primary font-medium' : ''}`}>{s.name}</p>
                                  <p className="text-xs text-muted-foreground truncate">{s.artist}{s.source ? ` · ${songSourceText(s)}` : ''}</p>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </>
                )}
                {inDesktopShell && (
                  <button
                    type="button"
                    onClick={toggleLyricsVisible}
                    aria-label={lyricsVisible ? '隐藏桌面歌词' : '显示桌面歌词'}
                    aria-pressed={lyricsVisible}
                    className={`player-stage__tool ${lyricsVisible ? 'text-primary' : ''}`}
                    title={lyricsVisible ? '隐藏桌面歌词' : '显示桌面歌词'}
                  >
                    <Captions size={20} />
                  </button>
                )}
                <VolumeControl
                  volume={volume}
                  muted={muted}
                  onVolumeChange={setVolume}
                  onToggleMute={toggleMute}
                  iconSize={20}
                  openUp
                />
                <SleepTimerControl {...sleepTimerControlProps} align="right" />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 全局唯一 audio:整个队列始终复用同一媒体元素，保持 Android 音频焦点和 MediaSession 连续。 */}
      {!usesNativePlayback && <audio
        ref={audioRef}
        data-audio-slot="primary"
        preload="auto"
        playsInline
        onError={handleError}
        onEnded={handleEnded}
        onPlay={handlePlay}
        onPlaying={handlePlaying}
        onPause={handlePause}
        onStalled={handleBufferEvent}
        onWaiting={handleBufferEvent}
        onSuspend={handleBufferEvent}
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleLoadedMetadata}
        style={{ display: 'none' }}
      />}
    </>
  );
};
