// 启动计时采集的门禁(2026-12「手机启动好久才能播放」)。
//
// 只测纯函数与源码契约:不需要浏览器、不需要真机。
// 运行: node scripts/playerStartupTimeline.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createStartupTimeline,
  markStartupStage,
  startupDiagnosticFields,
} from '../src/contexts/playerStartupTimeline.js';

// ---- 1. 阶段只记录第一次 ----
//
// 这是本模块唯一有"状态"的地方,也是最容易写错的:直接赋值的话,
// 切歌/重渲染会把首次就绪的时刻覆盖成后来的值,量的就不是启动而是最后一首歌。
{
  const timeline = createStartupTimeline();
  markStartupStage(timeline, 'firstAudio', 5000);
  markStartupStage(timeline, 'firstAudio', 9000);
  assert.equal(timeline.firstAudio, 5000, '同一阶段必须只认第一次,否则切歌会冲掉启动耗时');
}

// ---- 1b. jsStart 有初值,且不是 0 ----
//
// 这条防的是本模块第一版的真实缺陷:原本想在 Provider 的 useEffect 里记 jsStart,
// 而 0 同时被当作"未记录",于是 ① 记 0 不算记录、② setTimeout 式的补记也覆盖不上,
// 结果是整条时间线基准恒为 0,换算全错。现在 jsStart 在模块求值时取,
// 必须是一个有限非负数(取不到 performance 时才允许是 0)。
{
  const timeline = createStartupTimeline();
  assert.ok(
    Number.isFinite(timeline.jsStart) && timeline.jsStart >= 0,
    'jsStart 必须是有限非负数',
  );
  assert.notEqual(timeline.jsStart, undefined);
  assert.notEqual(timeline.providerMount, undefined, '时间线字段必须齐全');
}

// ---- 2. 未知阶段不得凭空长出字段 ----
{
  const timeline = createStartupTimeline();
  markStartupStage(timeline, 'notAStage', 123);
  assert.deepEqual(
    Object.keys(timeline).sort(),
    ['firstAudio', 'firstPlaying', 'jsStart', 'playRequest', 'playerReady', 'providerMount'],
    '拼错阶段名必须被无声忽略,不能污染时间线对象',
  );
}

// ---- 3. 非法时间戳不得写入 ----
//
// 注意 jsStart 在模块求值时就有非零初值(那是整条时间线的公共基准),
// 所以这里验的是"非法值不得覆盖掉已有值",而不是"必须是 0"。
{
  const timeline = createStartupTimeline();
  const before = timeline.jsStart;
  markStartupStage(timeline, 'jsStart', Number.NaN);
  markStartupStage(timeline, 'jsStart', -1);
  markStartupStage(timeline, 'jsStart', Number.POSITIVE_INFINITY);
  markStartupStage(timeline, 'jsStart', 'not-a-number');
  assert.equal(timeline.jsStart, before, 'NaN/负数/Infinity/非数字一律不得写入或覆盖');

  const fresh = createStartupTimeline();
  markStartupStage(fresh, 'firstAudio', Number.NaN);
  assert.equal(fresh.firstAudio, 0, '未发生的阶段必须保持 0');
}

// ---- 4. 相对毫秒换算 ----
//
// jsStart 是模块求值时取的基准,不能让测试依赖它的真实值,所以这里显式覆盖成
// 一个已知值再验换算 —— 否则测试会在不同机器/不同启动时机下给出不同结果。
{
  const timeline = createStartupTimeline();
  timeline.jsStart = 300;
  markStartupStage(timeline, 'providerMount', 420);
  markStartupStage(timeline, 'playerReady', 650);
  markStartupStage(timeline, 'playRequest', 800);
  markStartupStage(timeline, 'firstPlaying', 900);
  markStartupStage(timeline, 'firstAudio', 1180);
  assert.deepEqual(startupDiagnosticFields(timeline), {
    startup_js_ms: 300,
    startup_provider_ms: 120,
    startup_player_ready_ms: 350,
    startup_play_request_ms: 500,
    startup_first_playing_ms: 600,
    startup_first_audio_ms: 880,
  }, '所有阶段必须换算成「距 JS 开始」的相对毫秒,否则没法直接相减看空档');

  // 这两段差异是本模块存在的意义:启动成本 vs 起播成本。
  // 注意字段已是相对 jsStart 的值,所以启动成本直接就是 play_request 本身,
  // 再减一次 jsStart 会把基准扣两遍(本鱼第一版就写错在这里,被门禁当场抓出)。
  const f = startupDiagnosticFields(timeline);
  assert.equal(f.startup_play_request_ms, 500, '启动成本 = 请求播放(已是相对 jsStart)');
  assert.equal(f.startup_first_audio_ms - f.startup_play_request_ms, 380, '起播成本 = 出声 − 请求播放');
}

// ---- 5. 未发生的阶段必须是 0,不能是负数或 NaN ----
{
  const timeline = createStartupTimeline();
  const fields = startupDiagnosticFields(timeline);
  assert.equal(fields.startup_first_audio_ms, 0, '还没出声时必须是 0(三态:0=未发生)');
  assert.equal(fields.startup_player_ready_ms, 0);
  for (const [key, value] of Object.entries(fields)) {
    assert.ok(Number.isFinite(value) && value >= 0, `${key} 必须是有限非负数,实际 ${value}`);
  }
}

// ---- 6. 退化输入不得抛错(诊断永远不能反向破坏播放) ----
{
  assert.doesNotThrow(() => startupDiagnosticFields(null));
  assert.doesNotThrow(() => startupDiagnosticFields(undefined));
  assert.doesNotThrow(() => markStartupStage(null, 'jsStart', 1));
  assert.deepEqual(
    startupDiagnosticFields(null),
    {
      startup_js_ms: 0,
      startup_provider_ms: 0,
      startup_player_ready_ms: 0,
      startup_play_request_ms: 0,
      startup_first_playing_ms: 0,
      startup_first_audio_ms: 0,
    },
  );
}

// ---- 7. jsStart 缺失(取不到 performance)时,各阶段退化为绝对时间 ----
//
// 真实场景:极老 WebView 里 performance.now 可能不存在,module 求值时基准会是 0。
// 这时若把所有阶段归零,日志会看起来"一切正常但全是 0",比报错更难排查。
// 宁可上报绝对值也不要丢信息。
{
  const timeline = createStartupTimeline();
  timeline.jsStart = 0;
  markStartupStage(timeline, 'playerReady', 700);
  assert.equal(startupDiagnosticFields(timeline).startup_player_ready_ms, 700);
}

// ---- 8. 源码契约:两个 Provider 都必须接线,且诊断事件白名单要放行 ----
//
// 这一节防的是"文件写了但没人调用"——本项目已经有过先例
// (找歌页搜索框的补全 hook 写好了却从未被调用)。
const nativeProvider = await readFile(
  new URL('../src/contexts/NativePlayerProvider.js', import.meta.url),
  'utf8',
);
assert.match(nativeProvider, /markStartupStage\(/, '原生 Provider 必须记录启动阶段');
assert.match(nativeProvider, /startupDiagnosticFields\(/, '原生 Provider 必须把计时塞进诊断事件');
assert.match(nativeProvider, /'firstAudio'/, '原生 Provider 必须记录首次出声时刻');
assert.match(nativeProvider, /'playRequest'/, '原生 Provider 必须记录用户请求播放 —— 否则起播成本与启动成本分不开');

// ★ 六个阶段必须**逐个**在两个 Provider 里都有着落。
//
// 这条是本鱼用真机换来的:2026-12-07 部署后实测,startup_provider_ms 与
// startup_player_ready_ms 恒为 0 —— 因为只给 Web 侧写了 mark,原生侧压根没调。
// 光断言"存在 markStartupStage 调用"是不够的,必须逐阶段点名。
for (const stage of ['providerMount', 'playerReady', 'playRequest', 'firstAudio']) {
  assert.match(
    nativeProvider,
    new RegExp(`markStartupStage\\([^)]*'${stage}'`),
    `原生 Provider 必须记录 '${stage}' 阶段 —— 漏一个就是该字段恒为 0,而接口照样返回 204,`
    + '看起来"上报成功"实际什么都没量到(2026-12-07 真机实测踩到过)',
  );
}

const webProvider = await readFile(
  new URL('../src/contexts/PlayerContext.js', import.meta.url),
  'utf8',
);
assert.match(webProvider, /markStartupStage\(/, 'Web Provider 同样要记录 —— 否则只有安卓有数据,无法对照');
for (const stage of ['providerMount', 'playerReady', 'playRequest', 'firstPlaying', 'firstAudio']) {
  assert.match(
    webProvider,
    new RegExp(`markStartupStage\\([^)]*'${stage}'`),
    `Web Provider 必须记录 '${stage}' 阶段`,
  );
}

// 这一节验**运行时行为**,不验源码字面量:字段经 startupDiagnosticFields() 展开注入,
// 源码里不会出现 `startup_js_ms` 这种字面量键名(用正则查它只会误报)。
const { buildPlaybackDiagnostic } = await import('../src/contexts/playerPlayback.js');
{
  const timeline = createStartupTimeline();
  timeline.jsStart = 200;
  markStartupStage(timeline, 'firstAudio', 950);
  const payload = buildPlaybackDiagnostic({
    event: 'startup_ready',
    song: { source: 'qq', id: 'abc' },
    startupTimeline: timeline,
  });
  assert.equal(payload.startup_js_ms, 200, '诊断载荷必须真的带上启动计时');
  assert.equal(payload.startup_first_audio_ms, 750, '首次出声的相对毫秒必须进载荷');
}

// 不传时间线时也必须产出完整字段(全 0),否则老调用点会让后端收到缺失键。
{
  const payload = buildPlaybackDiagnostic({ event: 'playing', song: { source: 'qq', id: 'x' } });
  for (const key of [
    'startup_js_ms',
    'startup_provider_ms',
    'startup_player_ready_ms',
    'startup_first_playing_ms',
    'startup_first_audio_ms',
  ]) {
    assert.equal(payload[key], 0, `${key} 缺省必须是 0,不能是 undefined`);
  }
}

const backendSource = await readFile(
  new URL('../../backend/internal/web/playback_diagnostics.go', import.meta.url),
  'utf8',
);
assert.match(
  backendSource,
  /StartupFirstAudioMs/,
  '后端必须接收 startup_first_audio_ms —— 否则字段在 ShouldBindJSON 阶段就被丢弃',
);

console.log('playerStartupTimeline tests passed');
