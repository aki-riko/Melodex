import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getStreamUrl, coverProxyUrl, recordPlayHistory, reportPlaybackDiagnostic, saveToServer, serverSaveSucceeded, probePlaybackAvailability, switchSource as switchSongSource } from '../services/musicdl.js';
import { normalizeSong } from '../utils/songFields.js';
import { songIdentityKey } from '../utils/songIdentity.js';
import { useAuth } from './AuthContext.js';
import { useServerDownloads } from './ServerDownloadsContext.js';
import { autoDownloadOnPlayPlan, retainAutoDownloadAttempt } from './playerAutoDownload.js';
import { createPlaySequencer } from './playSequence.js';
import { nextPlaybackMode } from './playerQueue.js';
import {
  createSleepTimer,
  getSleepTimerRemainingMs,
  loadStopAfterTrackPreference,
  saveStopAfterTrackPreference,
} from './playerSleepTimer.js';
import {
  armSeekTarget,
  beginScrub,
  createScrubState,
  endScrub,
  isScrubbingActive,
  resetScrubState,
  shouldApplyProgressReport,
} from './playerScrub.js';
import {
  NativePlayback,
  buildNativeQueue,
  nativePlaybackSnapshot,
  nativeSeekDiagnostic,
} from './nativePlayback.js';
import { createStartupTimeline, markStartupStage, startupDiagnosticFields } from './playerStartupTimeline.js';
import { resolveNativePlaybackFailure } from './nativePlaybackRecovery.js';
import { createPlaybackStateFlapDetector, formatFlapDiagnosticReason } from './playerStateFlap.js';
import { sourceLabel } from '../utils/sourceLabels.js';

const VOLUME_KEY = 'melodex_volume';
const MODE_KEY = 'melodex_play_mode';
const playbackKey = (userId) => `melodex_playback_${userId || 'anon'}`;

const loadVolume = () => {
  const value = Number.parseFloat(localStorage.getItem(VOLUME_KEY));
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
};

const loadMode = () => {
  const value = localStorage.getItem(MODE_KEY);
  return ['order', 'loop', 'repeat', 'shuffle'].includes(value) ? value : 'loop';
};

export default function NativePlayerProvider({ context: PlayerContext, progressContext: PlayerProgressContext, children }) {
  const [nowPlaying, setNowPlaying] = useState(null);
  const [notice, setNotice] = useState('');
  const [isPaused, setIsPaused] = useState(true);
  const [progress, setProgress] = useState({ cur: 0, dur: 0 });
  const [mode, setModeState] = useState(loadMode);
  const [volume, setVolumeState] = useState(loadVolume);
  const [muted, setMuted] = useState(false);
  const [queue, setQueue] = useState([]);
  const [sleepTimer, setSleepTimer] = useState(null);
  const [sleepRemainingMs, setSleepRemainingMs] = useState(0);
  const [sleepStopAfterTrack, setSleepStopAfterTrackState] = useState(loadStopAfterTrackPreference);
  const audioRef = useRef(null);
  // 启动计时(2026-12「手机启动好久才能播放」)。见 playerStartupTimeline.js。
  // 安卓端诊断此前只有 seek_requested 一种事件,完全没有启动耗时,
  // 导致"好久"到底是哪一段一直靠猜 —— 这里补上。
  const startupTimelineRef = useRef(createStartupTimeline());
  // 启动耗时只上报一次(见 applyNativeState 末尾),用 ref 防重复。
  const startupReportedRef = useRef(false);
  const queueRef = useRef([]);
  // 连点切歌守卫(见 playSequence.js):只有最后一次点歌的异步调用能推进播放。
  const playSequenceRef = useRef(null);
  if (!playSequenceRef.current) playSequenceRef.current = createPlaySequencer();
  // 原生播放状态高频翻转检测(见 playerStateFlap.js):正常的单次暂停/切歌远达不到阈值。
  const stateFlapDetectorRef = useRef(null);
  if (!stateFlapDetectorRef.current) stateFlapDetectorRef.current = createPlaybackStateFlapDetector();
  const playbackRecoverySeqRef = useRef(0);
  const recoveringSongKeysRef = useRef(new Set());
  const attemptedRecoverySongKeysRef = useRef(new Set());
  const nowPlayingRef = useRef(null);
  const modeRef = useRef(mode);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const sleepTimerRef = useRef(null);
  const pendingStopAfterTrackRef = useRef(false);
  const sleepStopAfterTrackRef = useRef(sleepStopAfterTrack);
  const restoredRef = useRef(false);
  const recordedSongRef = useRef('');
  const autoDownloadedRef = useRef(new Set());
  const lastSavedAtRef = useRef(0);
  // 拖动仲裁(见 playerScrub.js)。原生侧尤其需要:插件每 500ms 轮询一次
  // player.currentPosition,拖动中的旧 positionMs 会盖掉刚拖到的新位置
  // —— 这就是手机端"拖完回弹"的直接原因。
  const scrubRef = useRef(createScrubState());
  const { user, offline } = useAuth();
  const { downloadedCopy } = useServerDownloads();
  const userId = user?.id || 0;

  useEffect(() => { nowPlayingRef.current = nowPlaying; }, [nowPlaying]);
  useEffect(() => { modeRef.current = mode; localStorage.setItem(MODE_KEY, mode); }, [mode]);
  useEffect(() => { volumeRef.current = volume; localStorage.setItem(VOLUME_KEY, String(volume)); }, [volume]);
  useEffect(() => { mutedRef.current = muted; }, [muted]);
  useEffect(() => { sleepTimerRef.current = sleepTimer; }, [sleepTimer]);
  useEffect(() => {
    sleepStopAfterTrackRef.current = sleepStopAfterTrack;
    saveStopAfterTrackPreference(sleepStopAfterTrack);
    const timer = sleepTimerRef.current;
    if (timer) {
      NativePlayback.setSleepTimer({
        deadlineMs: timer.endsAt,
        mode: sleepStopAfterTrack ? 'track' : 'immediate',
      }).catch((error) => console.warn('同步原生睡眠定时模式失败', error));
    }
  }, [sleepStopAfterTrack]);

  const savePlayback = useCallback((cur) => {
    try {
      const song = nowPlayingRef.current;
      if (!song) return;
      localStorage.setItem(playbackKey(userId), JSON.stringify({
        song,
        queue: queueRef.current,
        cur: Math.max(0, Number(cur) || 0),
      }));
    } catch {
      // localStorage 配额或隐私模式异常不影响播放。
    }
  }, [userId]);

  const recordStartedSong = useCallback((song) => {
    if (offline || !song) return;
    const key = songIdentityKey(song);
    if (!key || recordedSongRef.current === key) return;
    recordedSongRef.current = key;
    Promise.resolve(recordPlayHistory(song)).catch((error) => console.warn('记录播放历史失败', error));
    const plan = autoDownloadOnPlayPlan(song, downloadedCopy);
    if (!plan.download || autoDownloadedRef.current.has(key)) return;
    autoDownloadedRef.current.add(key);
    saveToServer(song)
      .then((result) => {
        if (serverSaveSucceeded(result)) return;
        // 升级失败即放弃本次会话(保留 key 不再重试);首次下载失败保留重试语义。
        retainAutoDownloadAttempt(autoDownloadedRef.current, key, plan.upgrade);
        // 与 PlayerContext 一致:后端 200 但未真正入库也要能看见。
        console.warn('原生播放自动下载未成功', song?.name, result);
      })
      .catch((error) => {
        retainAutoDownloadAttempt(autoDownloadedRef.current, key, plan.upgrade);
        console.warn('原生播放自动下载失败', error);
      });
  }, [downloadedCopy, offline]);

  const applyNativeState = useCallback((rawState) => {
    const snapshot = nativePlaybackSnapshot(rawState, queueRef.current);
    // 首次真正出声:原生明确回报 isPlaying=true 才算。
    // 不能用 playWhenReady 或进度>0 代替 —— 前者只表示"想播",
    // 后者在 prepare 早期就可能有值。只有 isPlaying 代表解码器已在出音频。
    // 上报只在这一处、且只发一次(见本函数末尾)。
    if (snapshot.isPlaying) markStartupStage(startupTimelineRef.current, 'firstAudio');

    // 用户请求播放的时刻。**原生侧必须在这里判,不能只靠 JS 的 togglePlay**:
    // 真机实测(2026-12-07)用媒体键 volume/keyevent 85 触发时,走的是
    // 原生 MediaSession 回调,根本不经过 JS 的 togglePlay —— 第一版就因此
    // 漏记了 playRequest(startup_play_request_ms 恒为 0)。
    // 判据用 playWhenReady 由 false→true 的首次翻转,因为那正是"有人要它播"。
    // markStartupStage 只认第一次,所以后续暂停/继续不会覆盖。
    if (snapshot.playWhenReady) {
      markStartupStage(startupTimelineRef.current, 'playRequest');
    }
    if (snapshot.song) {
      const changed = songIdentityKey(nowPlayingRef.current || {}) !== songIdentityKey(snapshot.song);
      nowPlayingRef.current = snapshot.song;
      setNowPlaying(snapshot.song);
      if (changed || snapshot.isPlaying) recordStartedSong(snapshot.song);
      // 原生切歌(自动续播/锁屏上一首)时上一首的闸门必须清掉。
      if (changed) resetScrubState(scrubRef.current);
    }
    // 拖动中或跳转尚未到位时,原生的 positionMs 是"旧位置",写进去就是回弹。
    // 但时长不受闸门影响(它只跟这首歌有关,拖动不会改变它)。
    const progressApplies = shouldApplyProgressReport(scrubRef.current, snapshot.progress.cur);
    if (progressApplies) {
      setProgress(snapshot.progress);
    } else {
      setProgress((current) => ({ cur: current.cur, dur: snapshot.progress.dur || current.dur }));
    }
    setIsPaused(snapshot.isPaused);

    // 快照只存已落到界面的位置,否则回弹前的旧值会被持久化。
    const now = Date.now();
    if (progressApplies && (now - lastSavedAtRef.current >= 5000 || snapshot.isPaused)) {
      lastSavedAtRef.current = now;
      savePlayback(snapshot.progress.cur);
    }

    const timer = sleepTimerRef.current;
    if (timer && snapshot.isPaused && Date.now() >= timer.endsAt) {
      const stoppedAfterTrack = timer.pendingEndOfTrack || pendingStopAfterTrackRef.current;
      pendingStopAfterTrackRef.current = false;
      sleepTimerRef.current = null;
      setSleepTimer(null);
      setSleepRemainingMs(0);
      setNotice(stoppedAfterTrack ? '睡眠定时已在本曲结束后停止播放。' : '睡眠定时已停止播放。');
    }

    if (pendingStopAfterTrackRef.current && snapshot.isPaused && !snapshot.playWhenReady) {
      pendingStopAfterTrackRef.current = false;
      sleepTimerRef.current = null;
      setSleepTimer(null);
      setSleepRemainingMs(0);
      NativePlayback.setStopAfterCurrent({ enabled: false }).catch((error) => console.warn('恢复连续播放模式失败', error));
      setNotice('睡眠定时已在本曲结束后停止播放。');
    }

    // 启动耗时上报:**只发一次**,在首次真正出声那一刻。
    //
    // 为什么不放进 applyNativeState 的常规诊断里:原生每 500ms 推一次状态,
    // 那样一条启动数据会变成几十条重复日志,反而把真正的空档淹掉。
    // 也不在"队列恢复完"就报 —— 恢复完不等于出声,而用户抱怨的正是"不出声"。
    if (snapshot.isPlaying && !startupReportedRef.current) {
      startupReportedRef.current = true;
      reportPlaybackDiagnostic({
        event: 'startup_ready',
        source: snapshot.song?.source || '',
        song_id: snapshot.song?.id ? String(snapshot.song.id) : '',
        current_time: snapshot.progress.cur,
        duration: snapshot.progress.dur,
        ...startupDiagnosticFields(startupTimelineRef.current),
      }).catch((error) => console.debug('启动计时上报失败', error));
    }

    // 暂停/播放来回切换取证:原生状态在短时间内高频翻转时把证据落到服务端日志。
    // 不猜触发源、也不拦截命令 —— 只回答"是暂停/播放在翻,还是缓冲态在抖"(见 playerStateFlap.js)。
    const flap = stateFlapDetectorRef.current.observe(snapshot);
    if (flap) {
      reportPlaybackDiagnostic({
        event: 'state_flap',
        source: snapshot.song?.source || '',
        song_id: snapshot.song?.id ? String(snapshot.song.id) : '',
        current_time: snapshot.progress.cur,
        duration: snapshot.progress.dur,
        paused: snapshot.isPaused,
        ready_state: snapshot.playbackState,
        mode: modeRef.current,
        queue_length: queueRef.current.length,
        reason: formatFlapDiagnosticReason(flap),
      }).catch((error) => console.debug('状态翻转诊断上报失败', error));
    }
  }, [recordStartedSong, savePlayback]);

  // Provider 挂载 + 播放器就绪。
  //
  // ★ 这两处是本鱼第一版漏掉的(2026-12-07 部署后真机实测抓出:
  //   startup_provider_ms 与 startup_player_ready_ms 恒为 0)。
  //   原因很直白 —— 只在 Web 侧写了 mark,原生侧压根没调。
  //   原生 Provider 里"播放器就绪"的语义与 Web 不同:它不是 audio 元素能播,
  //   而是**原生 controller 已连上**(addListener 成功挂上),所以标在 connect 之后。
  useEffect(() => {
    markStartupStage(startupTimelineRef.current, 'providerMount');
  }, []);

  const nativeQueue = useCallback((songs) => buildNativeQueue(songs, {
    streamUrl: getStreamUrl,
    coverUrl: coverProxyUrl,
  }), []);

  const setNativeQueue = useCallback(async (songs, startIndex, positionSeconds = 0) => {
    await NativePlayback.setQueue({
      items: nativeQueue(songs),
      startIndex,
      positionMs: Math.max(0, Number(positionSeconds) || 0) * 1000,
    });
    await NativePlayback.setPlaybackMode({ mode: modeRef.current });
    await NativePlayback.setVolume({ volume: mutedRef.current ? 0 : volumeRef.current });
  }, [nativeQueue]);

  const recoverNativePlayback = useCallback(async (error) => {
    const song = nowPlayingRef.current;
    if (!song) {
      setIsPaused(true);
      setNotice(`原生播放器错误：${error?.message || '未知错误'}`);
      return;
    }
    const failedKey = songIdentityKey(song);
    if (recoveringSongKeysRef.current.has(failedKey)
      || attemptedRecoverySongKeysRef.current.has(failedKey)) return;
    recoveringSongKeysRef.current.add(failedKey);
    attemptedRecoverySongKeysRef.current.add(failedKey);
    const recoverySeq = ++playbackRecoverySeqRef.current;
    const playToken = playSequenceRef.current.begin();
    let recoverySongKey = failedKey;
    const isCurrentRecovery = () => recoverySeq === playbackRecoverySeqRef.current
      && playSequenceRef.current.isLatest(playToken)
      && songIdentityKey(nowPlayingRef.current || {}) === recoverySongKey;

    setIsPaused(true);
    let failureReason = '';
    try {
      const { reason, replacement, sourceUnavailable } = await resolveNativePlaybackFailure(song, {
        probePlaybackAvailability,
        switchSource: switchSongSource,
        onUnavailable: (detail) => {
          if (!isCurrentRecovery()) return;
          failureReason = detail;
          setNotice(detail
            ? `「${song.name}」${detail}，正在自动换源…`
            : `「${song.name}」当前来源无法播放，正在自动换源…`);
        },
      });
      failureReason = reason;
      if (!isCurrentRecovery()) return;

      if (!replacement) {
        if (sourceUnavailable && reason) {
          setNotice(`「${song.name}」${reason}。未找到可播放的替代版本，请手动换源或换一首。`);
        } else {
          setNotice(`「${song.name}」原生播放器错误：${error?.message || '未知错误'}。可尝试手动换源或换一首。`);
        }
        return;
      }

      const nextQueue = queueRef.current.map((item) => (
        songIdentityKey(item) === failedKey ? replacement : item
      ));
      if (!nextQueue.some((item) => songIdentityKey(item) === songIdentityKey(replacement))) {
        nextQueue.unshift(replacement);
      }
      const resolvedIndex = Math.max(0, nextQueue.findIndex((item) => (
        songIdentityKey(item) === songIdentityKey(replacement)
      )));
      recoverySongKey = songIdentityKey(replacement);
      queueRef.current = nextQueue;
      setQueue(nextQueue);
      nowPlayingRef.current = replacement;
      setNowPlaying(replacement);
      setProgress({ cur: 0, dur: Number(replacement.duration) || 0 });
      await setNativeQueue(nextQueue, resolvedIndex, 0);
      if (!isCurrentRecovery()) return;
      await NativePlayback.play();
      if (isCurrentRecovery()) {
        setNotice(`「${song.name}」已自动切换到${sourceLabel(replacement.source)}。`);
      }
    } catch (recoveryError) {
      if (!isCurrentRecovery()) return;
      const detail = failureReason || recoveryError?.message || error?.message || '未知错误';
      setNotice(`「${song.name}」自动换源失败：${detail}。请手动换源或换一首。`);
    } finally {
      recoveringSongKeysRef.current.delete(failedKey);
    }
  }, [setNativeQueue]);

  useEffect(() => {
    let cancelled = false;
    const handles = [];
    const connect = async () => {
      const stateHandle = await NativePlayback.addListener('playbackState', (state) => {
        if (!cancelled) applyNativeState(state);
      });
      handles.push(stateHandle);
      const errorHandle = await NativePlayback.addListener('playbackError', (error) => {
        if (!cancelled) recoverNativePlayback(error);
      });
      handles.push(errorHandle);
      if (!cancelled) markStartupStage(startupTimelineRef.current, 'playerReady');
    };
    connect().catch((error) => setNotice(`连接原生播放器失败：${error?.message || error}`));
    return () => {
      cancelled = true;
      handles.forEach((handle) => handle.remove().catch(() => {}));
    };
  }, [applyNativeState, recoverNativePlayback]);

  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    let saved = null;
    try {
      const raw = localStorage.getItem(playbackKey(userId));
      saved = raw ? JSON.parse(raw) : null;
    } catch {
      saved = null;
    }
    const restoredQueue = saved?.song
      ? (Array.isArray(saved.queue) && saved.queue.length ? saved.queue : [saved.song]).map(normalizeSong)
      : [];
    if (restoredQueue.length) {
      queueRef.current = restoredQueue;
      setQueue(restoredQueue);
      nowPlayingRef.current = normalizeSong(saved.song);
      setNowPlaying(nowPlayingRef.current);
      setProgress({ cur: Math.max(0, Number(saved.cur) || 0), dur: Number(saved.song.duration) || 0 });
    }
    NativePlayback.getState().then(async (state) => {
      if (state?.mediaItemCount > 0) {
        applyNativeState(state);
        return;
      }
      if (!restoredQueue.length) return;
      const targetKey = songIdentityKey(saved.song);
      const index = Math.max(0, restoredQueue.findIndex((song) => songIdentityKey(song) === targetKey));
      await setNativeQueue(restoredQueue, index, saved.cur);
    }).catch((error) => setNotice(`恢复原生播放器失败：${error?.message || error}`));
  }, [applyNativeState, setNativeQueue, userId]);

  const play = useCallback(async (song, list = []) => {
    const token = playSequenceRef.current.begin();
    const target = normalizeSong(song);
    const nextQueue = (Array.isArray(list) && list.length ? list : [target]).map(normalizeSong);
    const targetKey = songIdentityKey(target);
    attemptedRecoverySongKeysRef.current.delete(targetKey);
    const startIndex = Math.max(0, nextQueue.findIndex((item) => songIdentityKey(item) === targetKey));
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    nowPlayingRef.current = target;
    setNowPlaying(target);
    setNotice('');
    try {
      await setNativeQueue(nextQueue, startIndex, 0);
      // 连点切歌:更晚的点歌已经发出时,旧调用不再补发 play,也不再用旧错误
      // 覆盖新请求的界面状态(见 playSequence.js 的真实日志依据)。
      if (!playSequenceRef.current.isLatest(token)) return;
      await NativePlayback.play();
    } catch (error) {
      if (!playSequenceRef.current.isLatest(token)) return;
      setIsPaused(true);
      setNotice(`原生播放失败：${error?.message || error}`);
    }
  }, [setNativeQueue]);

  const playFromQueue = useCallback((song) => play(song, queueRef.current), [play]);
  const next = useCallback(() => NativePlayback.next().catch((error) => setNotice(`切换下一首失败：${error?.message || error}`)), []);
  const prev = useCallback(() => NativePlayback.previous().catch((error) => setNotice(`切换上一首失败：${error?.message || error}`)), []);
  const togglePlay = useCallback(() => {
    // 用户**明确请求播放**的时刻。冷启动恢复后状态是 PAUSED,
    // 这一下通常是用户发现没声音后手动点的 —— 只有记下它,才能把
    // "启动成本"(到点播放为止)与"起播成本"(点播到出声)分开。
    // 只认第一次:后续暂停/继续与启动无关,不该污染这条基线。
    if (isPaused) markStartupStage(startupTimelineRef.current, 'playRequest');
    const operation = isPaused ? NativePlayback.play() : NativePlayback.pause();
    operation.catch((error) => setNotice(`播放控制失败：${error?.message || error}`));
  }, [isPaused]);
  // 拖动中攒下的目标:松手后只发这一次真正的 seek(见 seek 里的实测说明)。
  const pendingScrubSeekRef = useRef(null);

  const performSeek = useCallback((value) => {
    // 立刻立闸:原生 seekTo 是异步 IPC,而插件每 500ms 还会报一次旧位置,
    // 不压住的话下一次轮询就把拇指位置顶掉(手机端回弹的主因)。
    armSeekTarget(scrubRef.current, value);
    const requestedMs = value * 1000;
    const song = nowPlayingRef.current;
    NativePlayback.seekTo({ positionMs: requestedMs })
      .then((result) => {
        // 取证:把「请求位置 / 播放器认不认 seek / 实际落点」一起送到服务端日志。
        // 失败绝不能影响播放,所以先构造再单独 catch。
        try {
          reportPlaybackDiagnostic({
            event: 'seek_requested',
            source: song?.source || '',
            song_id: song?.id ? String(song.id) : '',
            current_time: value,
            duration: Number(result?.seekDurationMs) > 0 ? Number(result.seekDurationMs) / 1000 : 0,
            ...nativeSeekDiagnostic(requestedMs, result),
          });
        } catch (error) {
          console.debug('seek 诊断上报失败', error);
        }
        // ★ 落点取证:MediaController 的 seekTo 是异步的,插件返回里的 currentPosition
        //   必然是**旧值**(2026-12 实测:请求 100s+ 时 applied 一直停在 26~34s,
        //   但那可能只是读取时机,不能据此断定 seek 失败)。
        //   600ms 后重新取一次状态,才能回答"到底跳没跳过去"。
        globalThis.setTimeout(() => {
          Promise.resolve(NativePlayback.getState?.())
            .then((state) => {
              if (!state) return;
              const positionMs = Math.max(0, Math.round(Number(state.positionMs) || 0));
              reportPlaybackDiagnostic({
                event: 'seek_settled',
                source: song?.source || '',
                song_id: song?.id ? String(song.id) : '',
                current_time: value,
                duration: Math.max(0, Number(state.durationMs) || 0) / 1000,
                seek_requested_ms: Math.round(requestedMs),
                seek_applied_ms: positionMs,
                seek_duration_ms: Math.max(0, Math.round(Number(state.durationMs) || 0)),
                seek_position_ms: positionMs,
                seekable: typeof state.seekable === 'boolean' ? String(state.seekable) : '',
                media_item_type: '',
              });
            })
            .catch(() => {});
        }, 600);
      })
      .catch((error) => setNotice(`跳转进度失败：${error?.message || error}`));
  }, []);

  const seek = useCallback((seconds) => {
    const value = Math.max(0, Number(seconds) || 0);
    setProgress((current) => ({ ...current, cur: value }));
    // ★ 拖动中**不**逐帧发 IPC seekTo。
    //   真机实测(2026-12,服务端日志):按住进度条拖动时每秒发出 16 条 seekTo,
    //   而 ExoPlayer 的 seek 是异步的,后一条会把前一条打断 —— 12 次请求期间
    //   currentPosition 一直停在 26~34s、从未跳到目标,表现就是
    //   「拖的时候声音完全不动,松手也不到位」。
    //   拖动中只认拇指(更新界面),松手后由 scrubHandlers 的 up/cancel/blur 补发一次。
    if (isScrubbingActive(scrubRef.current)) {
      armSeekTarget(scrubRef.current, value);
      pendingScrubSeekRef.current = value;
      return;
    }
    performSeek(value);
  }, [performSeek]);

  const flushScrubSeek = useCallback(() => {
    const value = pendingScrubSeekRef.current;
    if (value == null) return;
    pendingScrubSeekRef.current = null;
    performSeek(value);
  }, [performSeek]);

  // 进度条拖动句柄:与 Web 端同一套语义(拖动中只认拇指)。
  const scrubHandlers = useMemo(() => ({
    onPointerDown: () => beginScrub(scrubRef.current),
    onPointerUp: () => { endScrub(scrubRef.current); flushScrubSeek(); },
    onPointerCancel: () => { endScrub(scrubRef.current); flushScrubSeek(); },
    onBlur: () => { endScrub(scrubRef.current); flushScrubSeek(); },
    onKeyDown: (event) => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
        beginScrub(scrubRef.current);
      }
    },
    onKeyUp: () => { endScrub(scrubRef.current); flushScrubSeek(); },
  }), [flushScrubSeek]);

  const setMode = useCallback((nextValue) => {
    setModeState((current) => {
      const value = typeof nextValue === 'function' ? nextValue(current) : nextValue;
      modeRef.current = value;
      NativePlayback.setPlaybackMode({ mode: value }).catch((error) => console.warn('切换原生播放模式失败', error));
      return value;
    });
  }, []);
  const cycleMode = useCallback(() => setMode((current) => nextPlaybackMode(current)), [setMode]);

  const setVolume = useCallback((nextVolume) => {
    const value = Math.min(1, Math.max(0, Number(nextVolume) || 0));
    volumeRef.current = value;
    setVolumeState(value);
    if (value > 0) {
      mutedRef.current = false;
      setMuted(false);
    }
    NativePlayback.setVolume({ volume: value }).catch((error) => console.warn('设置原生音量失败', error));
  }, []);
  const toggleMute = useCallback(() => {
    setMuted((current) => {
      const nextMuted = !current;
      mutedRef.current = nextMuted;
      NativePlayback.setVolume({ volume: nextMuted ? 0 : volumeRef.current }).catch((error) => console.warn('切换原生静音失败', error));
      return nextMuted;
    });
  }, []);

  const clearSleepTimer = useCallback(() => {
    sleepTimerRef.current = null;
    pendingStopAfterTrackRef.current = false;
    setSleepTimer(null);
    setSleepRemainingMs(0);
    NativePlayback.clearSleepTimer().catch((error) => console.warn('取消原生睡眠定时失败', error));
    NativePlayback.setStopAfterCurrent({ enabled: false }).catch(() => {});
  }, []);
  const startSleepTimer = useCallback((minutes) => {
    const timer = createSleepTimer(minutes);
    if (!timer) return;
    sleepTimerRef.current = timer;
    setSleepTimer(timer);
    setSleepRemainingMs(getSleepTimerRemainingMs(timer));
    NativePlayback.setSleepTimer({
      deadlineMs: timer.endsAt,
      mode: sleepStopAfterTrackRef.current ? 'track' : 'immediate',
    }).catch((error) => setNotice(`设置原生睡眠定时失败：${error?.message || error}`));
    setNotice(`睡眠定时已设置为 ${minutes} 分钟。`);
  }, []);
  const cancelSleepTimer = useCallback(() => {
    clearSleepTimer();
    setNotice('睡眠定时已取消。');
  }, [clearSleepTimer]);
  const setSleepStopAfterTrack = useCallback((enabled) => setSleepStopAfterTrackState(Boolean(enabled)), []);

  useEffect(() => {
    if (!sleepTimer) return undefined;
    const tick = () => {
      const timer = sleepTimerRef.current;
      if (!timer) return;
      const remaining = getSleepTimerRemainingMs(timer);
      setSleepRemainingMs(remaining);
      if (remaining > 0) return;
      if (sleepStopAfterTrack && !isPaused) {
        if (!pendingStopAfterTrackRef.current) {
          pendingStopAfterTrackRef.current = true;
          setSleepTimer((current) => current ? { ...current, pendingEndOfTrack: true } : current);
          setNotice('睡眠定时已到点，播完当前歌曲后停止。');
        }
        return;
      }
      if (!isPaused) {
        // 原生服务负责锁屏场景；前台同时发一次暂停，覆盖 JS tick 与原生
        // 截止任务在同一时刻竞争时先清理原生任务的竞态。
        NativePlayback.pause().catch((error) => console.warn('睡眠定时暂停失败', error));
        setNotice('睡眠定时已停止播放。');
      }
      clearSleepTimer();
    };
    tick();
    const timerID = window.setInterval(tick, 1000);
    return () => window.clearInterval(timerID);
  }, [clearSleepTimer, isPaused, sleepStopAfterTrack, sleepTimer]);

  const noop = useCallback(() => {}, []);

  // 桌面歌词推送取「最新位置/进度」的两个读口 —— 与 WebPlayerProvider 同名同义。
  //
  // ★ 必须两边都有（`playerProviderContract.test.mjs` 会比对 controlValue 的键集合）：
  //   组件不知道自己跑在哪个平台，缺任何一边都是"只在安卓 / 只在 Web 坏"的运行时
  //   bug。第一次提交时本鱼只加了 Web 侧，CI 当场红在这里。
  //
  // ★ 原生侧的位置来自 `progress.cur` —— 它由原生 250ms 轮询推进（见
  //   `applyNativeState`），本身就是准的，不存在 Web 侧那种
  //   "state 是 timeupdate 采样值"的滞后问题。所以这里不需要
  //   `liveLyricsPosition()` 的音频插值，直接用快照即可。
  //   但**仍然要读 ref**：推送是自调度的定时任务，闭包捕获 state 会停在启动那一刻。
  const progressSnapshotRef = useRef(progress);
  const pausedSnapshotRef = useRef(isPaused);
  useEffect(() => { progressSnapshotRef.current = progress; }, [progress]);
  useEffect(() => { pausedSnapshotRef.current = isPaused; }, [isPaused]);

  const readLyricsPosition = useCallback(
    () => Math.max(0, Number(progressSnapshotRef.current.cur) || 0),
    [],
  );
  const readLyricsProgress = useCallback(
    () => ({ progress: progressSnapshotRef.current, paused: pausedSnapshotRef.current }),
    [],
  );
  // 与 WebPlayerProvider 同一套拆分(见 PlayerContext.js 顶部说明):
  // 控制面用 useMemo 稳定,进度单独一个 Provider —— 否则 4Hz 的进度会让
  // 所有 usePlayer() 消费者跟着重渲染。
  const controlValue = useMemo(() => ({
    nowPlaying,
    play,
    audioRef,
    notice,
    isPaused,
    mode,
    setMode,
    volume,
    setVolume,
    muted,
    toggleMute,
    cachedCoverUrl: '',
    queue,
    playFromQueue,
    sleepTimer,
    sleepRemainingMs,
    sleepStopAfterTrack,
    startSleepTimer,
    cancelSleepTimer,
    setSleepStopAfterTrack,
    isPlaying: (song) => Boolean(nowPlaying) && songIdentityKey(nowPlaying) === songIdentityKey(song),
    next,
    prev,
    togglePlay,
    seek,
    handleError: noop,
    handleEnded: noop,
    handlePlay: noop,
    handlePlaying: noop,
    handlePause: noop,
    handleBufferEvent: noop,
    // setIsPaused / setProgress **不在这里** —— 它们属于 PlayerProgressContext
    // (2026-11 契约测试抓出的重复暴露:P1-2 拆分时 Web 版移走了,原生版漏改,
    //  于是同一个 setter 同时出现在控制面与进度面两个 Context 里)。
    handleTimeUpdate: noop,
    handleLoadedMetadata: noop,
    savePlayback,
    cycleMode,
    scrubHandlers,
    readLyricsPosition,
    readLyricsProgress,
    usesNativePlayback: true,
  }), [
    nowPlaying, play, audioRef, notice, isPaused, mode, setMode, volume, setVolume,
    muted, toggleMute, queue, playFromQueue, sleepTimer, sleepRemainingMs,
    sleepStopAfterTrack, startSleepTimer, cancelSleepTimer, setSleepStopAfterTrack,
    next, prev, togglePlay, seek, savePlayback, cycleMode,
    scrubHandlers, noop, readLyricsPosition, readLyricsProgress,
  ]);

  // 进度:故意不稳定化,语义就是"每帧都变"。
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
}
