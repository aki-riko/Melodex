// 原生播放状态高频翻转检测（2026-12-19「听《盲选》时暂停/播放来回切换」事故）。
//
// 生产取证：16:24:46.8–16:24:56.1 共 9.3 秒内 media3 通知被重发约 55 次、
// 播放位置只前进约 1 秒 —— ExoPlayer 的播放状态在约 6~10Hz 反复翻转。
// 但手机主 logcat 环形缓冲只保留 ~15 分钟，等排查时 MelodexPlayback 的
// `controller command=play_pause` / `playWhenReady=` 日志已经滚掉，触发源至今没钉死。
//
// 这里不猜触发源、也不擅自拦截命令，只做一件事：原生状态每次经 Capacitor
// `playbackState` 事件到达 applyNativeState 时喂给检测器，短时间内翻转次数达到
// 阈值就产出一份诊断载荷，经 /music/playback_diagnostics 落到服务端日志
// （服务端日志 24h 可查，不会像 logcat 那样一滚就没）。
// 载荷区分 paused / playWhenReady / playbackState 三种翻转，下一次复现能直接
// 看出是"播放/暂停来回切"还是"READY↔BUFFERING 抖动"。
//
// 纯逻辑、可注入时钟，配 scripts/playerStateFlap.test.mjs 做运行期测试。

export const FLAP_WINDOW_MS = 10_000;
export const FLAP_MIN_CHANGES = 6;
export const FLAP_REPORT_COOLDOWN_MS = 60_000;

const asBit = (value) => (value ? 1 : 0);
const asState = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

// 会触发 media3 刷新通知、也会让「暂停/播放」图标翻面的三个字段。
// 任何一个变化都算一次翻转；轮询重复上报同一个状态不算。
export const playbackStateSignature = (snapshot) => {
  const state = snapshot || {};
  return [
    asBit(!state.isPaused),
    asBit(state.playWhenReady),
    asState(state.playbackState),
  ].join(':');
};

// 把检测结果压成 /music/playback_diagnostics 的 reason 字段。
// 后端 reason 上限 160 字节且只收白名单字段（不承接任意对象），所以用紧凑 ASCII。
export const formatFlapDiagnosticReason = (report) => {
  const value = report || {};
  const last = value.last || {};
  return [
    `changes=${asState(value.changes)}`,
    `paused_flips=${asState(value.pausedFlips)}`,
    `play_when_ready_flips=${asState(value.playWhenReadyFlips)}`,
    `playback_state_flips=${asState(value.playbackStateFlips)}`,
    `window_ms=${asState(value.windowMs)}`,
    `last=p${asBit(last.isPaused)}/r${asBit(last.playWhenReady)}/b${asState(last.playbackState)}`,
  ].join(';');
};

export const createPlaybackStateFlapDetector = ({
  windowMs = FLAP_WINDOW_MS,
  minChanges = FLAP_MIN_CHANGES,
  cooldownMs = FLAP_REPORT_COOLDOWN_MS,
  now = () => Date.now(),
} = {}) => {
  const windowSpan = Math.max(1, Number(windowMs) || FLAP_WINDOW_MS);
  const threshold = Math.max(2, Number(minChanges) || FLAP_MIN_CHANGES);
  const cooldown = Math.max(0, Number(cooldownMs) || 0);
  let lastSignature = '';
  let lastSnapshot = null;
  let changes = [];
  let lastReportedAt = -Infinity;

  const prune = (at) => {
    while (changes.length && at - changes[0].at > windowSpan) changes.shift();
  };

  const observe = (snapshot) => {
    if (!snapshot) return null;
    const signature = playbackStateSignature(snapshot);
    if (!lastSignature) {
      lastSignature = signature;
      lastSnapshot = snapshot;
      return null;
    }
    if (signature === lastSignature) {
      lastSnapshot = snapshot;
      return null;
    }
    const at = now();
    const prev = lastSnapshot || {};
    changes.push({
      at,
      pausedFlip: asBit(Boolean(prev.isPaused) !== Boolean(snapshot.isPaused)),
      playWhenReadyFlip: asBit(Boolean(prev.playWhenReady) !== Boolean(snapshot.playWhenReady)),
      playbackStateFlip: asBit(asState(prev.playbackState) !== asState(snapshot.playbackState)),
    });
    lastSignature = signature;
    lastSnapshot = snapshot;
    prune(at);
    if (changes.length < threshold) return null;
    if (at - lastReportedAt < cooldown) return null;
    lastReportedAt = at;
    const counts = changes.reduce(
      (acc, item) => ({
        pausedFlips: acc.pausedFlips + item.pausedFlip,
        playWhenReadyFlips: acc.playWhenReadyFlips + item.playWhenReadyFlip,
        playbackStateFlips: acc.playbackStateFlips + item.playbackStateFlip,
      }),
      { pausedFlips: 0, playWhenReadyFlips: 0, playbackStateFlips: 0 },
    );
    const report = {
      changes: changes.length,
      ...counts,
      windowMs: Math.max(0, Math.round(at - changes[0].at)),
      last: {
        isPaused: Boolean(snapshot.isPaused),
        playWhenReady: Boolean(snapshot.playWhenReady),
        playbackState: asState(snapshot.playbackState),
      },
    };
    changes = [];
    return report;
  };

  const reset = () => {
    lastSignature = '';
    lastSnapshot = null;
    changes = [];
    lastReportedAt = -Infinity;
  };

  return { observe, reset };
};
