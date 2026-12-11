// 连点切歌守卫契约测试(修「切换歌曲卡住」的竞态部分)。
//
// 2026-12-12 服务端日志:14 秒内同一首歌被 setMediaItems+prepare 了 3 次,
// 另两首歌各 1 次;旧连接要等后续命令处理完才释放,其中一条以 499
// (客户端主动断开)结束。play() 的「重建队列 → play」两段异步 IPC 会交错,
// 旧调用可能在更新的点歌之后补发 play、或用旧错误覆盖界面状态。
//
// createPlaySequencer 只做「最后一次胜出」,正常单次点歌时序不变。
//
// 运行: node scripts/playSequence.test.mjs (或 npm run test:play-sequence)

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createPlaySequencer } from '../src/contexts/playSequence.js';

const failures = [];
const check = (fn, label) => {
  try {
    fn();
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
  }
};

// ---------------- A. 纯逻辑 ----------------
check(() => {
  const sequencer = createPlaySequencer();
  const first = sequencer.begin();
  assert.equal(sequencer.isLatest(first), true, '单次点歌的 token 必须是最新');
  const second = sequencer.begin();
  assert.equal(sequencer.isLatest(first), false, '被更晚的点歌取代后,旧 token 必须失效');
  assert.equal(sequencer.isLatest(second), true, '最后点的那首必须有效');
}, '单实例:后发胜出');

check(() => {
  const a = createPlaySequencer();
  const b = createPlaySequencer();
  const tokenA = a.begin();
  b.begin();
  assert.equal(a.isLatest(tokenA), true, '两个守卫互不影响');
  b.begin();
  assert.equal(a.isLatest(tokenA), true, '另一个守卫的推进不得让本守卫失效');
}, '实例隔离');

check(() => {
  const sequencer = createPlaySequencer();
  const token = sequencer.begin();
  assert.equal(sequencer.isLatest(token + 1), false, '不认识/伪造的 token 必须判为过期');
  assert.equal(sequencer.isLatest(0), false, '初始序号不能通过');
}, '非法 token');

// ---------------- B. 静态门禁 ----------------
const provider = await readFile(new URL('../src/contexts/NativePlayerProvider.js', import.meta.url), 'utf8');
const code = provider
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

check(() => {
  assert.match(code, /import \{ createPlaySequencer \} from '\.\/playSequence\.js';/, '必须使用统一守卫实现');
  assert.match(code, /playSequenceRef\.current\.begin\(\)/, 'play() 入口必须领取序号');
  assert.match(code, /if \(!playSequenceRef\.current\.isLatest\(token\)\) return;/, '异步返回后必须校验是否仍是最新点歌');
}, 'NativePlayerProvider 接线');

check(() => {
  const playBlock = code.match(/const play = useCallback\(async \(song, list = \[\]\) => \{[\s\S]*?\n  \}, \[setNativeQueue\]\);/);
  assert.ok(playBlock, '必须能定位 play() 实现');
  const checks = playBlock[0].match(/isLatest\(token\)/g) || [];
  assert.equal(checks.length, 2, `play() 必须在 setQueue 成功与失败两条路径上都校验序号(实际 ${checks.length} 处)`);
  const catchCheckPos = playBlock[0].lastIndexOf('isLatest(token)');
  const failureNoticePos = playBlock[0].indexOf('原生播放失败');
  assert.ok(failureNoticePos > catchCheckPos, '失败提示必须在序号校验之后,不得被旧请求覆盖');
}, 'play() 两条路径都有守卫');

if (failures.length > 0) {
  console.error(`playSequence 契约测试失败 ${failures.length} 项:\n`);
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    'playSequence 契约测试通过:最后一次点歌胜出、旧异步调用不再补发 play 或覆盖提示、'
    + '单次点歌时序不变,守卫已接入 NativePlayerProvider.play()。',
  );
}
