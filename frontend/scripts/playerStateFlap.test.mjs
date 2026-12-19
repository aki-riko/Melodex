import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  FLAP_MIN_CHANGES,
  FLAP_REPORT_COOLDOWN_MS,
  FLAP_WINDOW_MS,
  createPlaybackStateFlapDetector,
  formatFlapDiagnosticReason,
  playbackStateSignature,
} from '../src/contexts/playerStateFlap.js';

// 门禁来历:2026-12-19「听《盲选》时暂停/播放来回切换」事故。
// 生产取证:9.3 秒内 media3 通知被重发约 55 次,播放位置只前进约 1 秒 ——
// 播放器状态在约 6~10Hz 翻转;但手机主 logcat 环形缓冲只有 ~15 分钟,
// 排查时 MelodexPlayback 的命令日志已经滚掉,触发源没钉死。
// 这里锁三件事:
//   ① 高频翻转必须被检测到并产出可区分 paused / playWhenReady / playbackState 的载荷;
//   ② 正常播放/单次暂停/500ms 轮询重复不得误报;
//   ③ 检测器真的接进了 NativePlayerProvider.applyNativeState 并把 state_flap 发出去。

// ---- 1. 复现事故形态:每秒约 7 次 play/pause 交替,应触发一次上报 ----
{
  let now = 1_000;
  const detector = createPlaybackStateFlapDetector({ now: () => now });
  const playing = { isPaused: false, playWhenReady: true, playbackState: 3, isPlaying: true };
  const paused = { isPaused: true, playWhenReady: false, playbackState: 3, isPlaying: false };
  assert.equal(detector.observe(playing), null, '首个状态只做基线');
  let report = null;
  for (let i = 0; i < 20 && !report; i += 1) {
    now += 140;
    report = detector.observe(i % 2 === 0 ? paused : playing);
  }
  assert.ok(report, '每 140ms 翻转一次、6 次变化内必须触发上报');
  assert.equal(report.changes, FLAP_MIN_CHANGES, '首次上报应恰好在上报阈值处');
  assert.equal(report.pausedFlips, FLAP_MIN_CHANGES, '事故是暂停/播放交替,paused 翻转数要能看出来');
  assert.equal(report.playWhenReadyFlips, FLAP_MIN_CHANGES, 'playWhenReady 同步翻转也要计数');
  assert.equal(report.playbackStateFlips, 0, '这一形态没有缓冲态变化,不应混入 playbackState 计数');
  assert.equal(report.windowMs, 140 * (FLAP_MIN_CHANGES - 1), '窗口跨度 = 第 1 次到第 6 次翻转的耗时');
  assert.equal(report.last.isPaused, false, 'last 应记录触发那次观察的快照');

  const reason = formatFlapDiagnosticReason(report);
  assert.match(reason, /^changes=6;paused_flips=6;play_when_ready_flips=6;playback_state_flips=0;window_ms=700;last=p0\/r1\/b3$/);
  assert.ok(Buffer.byteLength(reason) <= 160, `reason 必须 ≤160 字节(后端截断上限),实际 ${Buffer.byteLength(reason)}`);
}

// ---- 2. 正常播放节奏 + 500ms 轮询重复快照绝不能误报 ----
{
  let now = 0;
  const detector = createPlaybackStateFlapDetector({ now: () => now });
  const sequence = [
    { isPaused: true, playWhenReady: true, playbackState: 2 }, // prepare/BUFFERING
    { isPaused: true, playWhenReady: true, playbackState: 2 }, // 500ms 轮询重复
    { isPaused: false, playWhenReady: true, playbackState: 3 }, // 起播 READY
    { isPaused: false, playWhenReady: true, playbackState: 3 },
    { isPaused: true, playWhenReady: false, playbackState: 3 }, // 用户点一次暂停
    { isPaused: false, playWhenReady: true, playbackState: 3 }, // 用户再点播放
  ];
  for (const snapshot of sequence) {
    now += 500;
    assert.equal(detector.observe(snapshot), null, '正常启停(3 次变化)不得触发翻转上报');
  }
  assert.equal(playbackStateSignature(sequence[0]), '0:1:2');
  assert.equal(playbackStateSignature(sequence[2]), '1:1:3');
}

// ---- 3. 冷却期内不重复上报,冷却后仍能再报 ----
{
  let now = 0;
  const detector = createPlaybackStateFlapDetector({ now: () => now });
  const a = { isPaused: false, playWhenReady: true, playbackState: 3 };
  const b = { isPaused: true, playWhenReady: false, playbackState: 3 };
  const flap = () => {
    let report = null;
    for (let i = 0; i < 8 && !report; i += 1) {
      now += 140;
      report = detector.observe(i % 2 === 0 ? a : b);
    }
    return report;
  };
  assert.ok(flap(), '第一次翻转应上报');
  assert.equal(flap(), null, '冷却期(默认 60s)内不得重复刷日志');
  now += FLAP_REPORT_COOLDOWN_MS + 1;
  assert.ok(flap(), '冷却结束后再次翻转应重新上报');
}

// ---- 4. 另一种形态:READY↔BUFFERING 抖动也能与暂停翻转区分 ----
{
  let now = 0;
  const detector = createPlaybackStateFlapDetector({ now: () => now });
  const ready = { isPaused: true, playWhenReady: true, playbackState: 3 }; // isPlaying=false 但 playWhenReady=true
  const buffering = { isPaused: true, playWhenReady: true, playbackState: 2 };
  detector.observe(ready);
  let report = null;
  for (let i = 0; i < 12 && !report; i += 1) {
    now += 120;
    report = detector.observe(i % 2 === 0 ? buffering : ready);
  }
  assert.ok(report, 'READY↔BUFFERING 抖动同样属于状态高频翻转,应上报');
  assert.equal(report.pausedFlips, 0, 'isPaused 没变,不应记成暂停翻转');
  assert.equal(report.playWhenReadyFlips, 0, 'playWhenReady 没变');
  assert.equal(report.playbackStateFlips, report.changes, '全部变化都应归到 playback_state_flips');
}

// ---- 5. 退化输入不得抛错 ----
{
  const detector = createPlaybackStateFlapDetector();
  assert.equal(detector.observe(null), null);
  assert.equal(detector.observe(undefined), null);
  assert.equal(detector.observe({}), null);
  detector.observe({ isPaused: false, playWhenReady: NaN, playbackState: 'x' });
  detector.observe({ isPaused: true, playWhenReady: undefined, playbackState: undefined });
  const reason = formatFlapDiagnosticReason(null);
  assert.match(reason, /^changes=0;/);
  assert.ok(FLAP_WINDOW_MS >= 5000 && FLAP_MIN_CHANGES >= 4, '阈值常量保持对"单次启停"免疫的量级');
}

// ---- 6. 接线门禁:检测器必须真的挂在原生状态入口上 ----
{
  const source = await readFile(new URL('../src/contexts/NativePlayerProvider.js', import.meta.url), 'utf8');
  assert.match(source, /from '\.\/playerStateFlap\.js'/, 'NativePlayerProvider 必须引用 playerStateFlap 模块');
  assert.match(source, /stateFlapDetectorRef\.current\.observe\(snapshot\)/, 'applyNativeState 必须把原生快照喂给检测器');
  assert.match(source, /event: 'state_flap'/, '检测到翻转必须以 state_flap 事件上报');
  assert.match(source, /reason: formatFlapDiagnosticReason\(flap\)/, 'state_flap 必须带压缩后的翻转计数 reason');
}

console.log('playerStateFlap.test.mjs: 全部通过');
