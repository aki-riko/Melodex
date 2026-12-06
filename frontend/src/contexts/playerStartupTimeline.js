// 启动到出声的计时采集(2026-12 排查「手机客户端启动后好久才能播放」)。
//
// ## 为什么单独一个模块
//
// 真机实测(见 docs/startup-latency-mobile.md)否掉了所有"播放器慢"的假设:
// 进程创建到原生 prepare 只用 622ms,按播放到 AudioTrack.start 只要 3ms。
// 所以「好久」不在这条链路上,而在**启动各阶段之间的空档**。
// 而现有 /music/playback_diagnostics 只有事件发生时的快照,没有"从启动算起
// 过了多久",根本无法判断空档在哪一段。
//
// 本模块只做一件事:**记录几个关键节点的 performance.now(),在诊断事件里
// 以相对毫秒上报**。它不参与任何播放决策,失败也绝不影响播放。
//
// ## 为什么用 performance.now() 而不是 Date.now()
//
// 判定的是"用户从看见图标到听见声音"的体感时长,而 performance.now()
// 单调递增、不受系统改时间/时区切换影响,正是这类时长测量的口径。
// 它的零点在导航开始时,所以 jsStart 天然就是一个很小的值
// (冷启动 WebView 里通常几百 ms),语义是"这份 JS 开始执行的时刻"。
//
// ## jsStart 的取值时机(踩过的坑)
//
// 第一版打算在 Provider 的 useEffect 里记 jsStart。那是错的:
//   ① 时间线对象用 0 表示"未记录",而 jsStart 想要的正是"零点附近的值",
//      两者撞在一起 —— 记 0 既不算已记录,也永远覆盖不上;
//   ② useEffect 已经晚于 JS 执行,量出来的是"挂载耗时"而不是"启动耗时"。
// 所以 jsStart 在**模块求值时**就取一次,作为整条时间线的公共基准。

// 模块求值时刻。同一份 bundle 里所有阶段共用这一个基准。
// 取不到 performance 的极老环境退回 0,此时各阶段上报绝对值(见下)。
export const STARTUP_JS_MARK = (() => {
  const value = Number(globalThis.performance?.now?.());
  return Number.isFinite(value) && value >= 0 ? value : 0;
})();

// 各阶段的名义时间戳(performance.now 口径)。0 表示未记录。
//
// playRequest 这个阶段是**必需的,不是锦上添花**:
// 真机实测冷启动恢复后状态是 PAUSED,App 自己不发起播放,要用户再点一次。
// 若只有 firstAudio,这个数里会混进"用户发现要点播放"的那段时间 ——
// 采出来的值既可能是"启动慢",也可能是"用户没意识到要点",无法区分。
// 有了 playRequest 就能拆成两段:
//   启动成本   = playRequest - jsStart
//   起播成本   = firstAudio  - playRequest
export const createStartupTimeline = () => ({
  jsStart: STARTUP_JS_MARK,
  providerMount: 0,
  playerReady: 0,
  playRequest: 0,
  firstPlaying: 0,
  firstAudio: 0,
});

// 记录一个阶段。**只记录第一次**,后续同阶段调用不覆盖 ——
// 否则切歌/重渲染会把"首次就绪"的时刻冲掉,量的就不是启动而是最后一次。
export const markStartupStage = (timeline, stage, now = globalThis.performance?.now?.()) => {
  if (!timeline || typeof timeline !== 'object') return timeline;
  // 用 hasOwnProperty 而不是 `stage in timeline`:后者会把原型链上的
  // toString/constructor 之类也当成合法阶段名,凭空写出垃圾字段。
  if (!Object.prototype.hasOwnProperty.call(timeline, stage)) return timeline;
  const value = Number(now);
  if (!Number.isFinite(value) || value < 0) return timeline;
  if (timeline[stage] > 0) return timeline;
  timeline[stage] = value;
  return timeline;
};

const roundMs = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
};

// 把时间线整理成诊断字段。全部是「距 JS 开始执行的毫秒数」,便于直接相减看空档。
//
// 三态:0 一律表示"该阶段还没发生",不是"耗时 0 毫秒"。
// 消费端(服务端日志)只打印数字,所以 0 与真实的小值不会混淆 ——
// 真实耗时不可能恰好为 0,最小也是 1。
export const startupDiagnosticFields = (timeline) => {
  const source = timeline && typeof timeline === 'object' ? timeline : {};
  const base = roundMs(source.jsStart);
  const elapsedSinceJsStart = (stage) => {
    const value = roundMs(source[stage]);
    if (value <= 0) return 0;
    return base > 0 ? Math.max(0, Math.round(value - base)) : value;
  };
  return {
    startup_js_ms: base,
    startup_provider_ms: elapsedSinceJsStart('providerMount'),
    startup_player_ready_ms: elapsedSinceJsStart('playerReady'),
    startup_play_request_ms: elapsedSinceJsStart('playRequest'),
    startup_first_playing_ms: elapsedSinceJsStart('firstPlaying'),
    startup_first_audio_ms: elapsedSinceJsStart('firstAudio'),
  };
};
