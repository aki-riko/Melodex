// 收藏去重契约测试(修「收藏一首已在服务器上的歌会重新下载」)。
//
// 2026-12-12 真实日志:用户收藏一首正在播放、流请求已经命中 server-copy 的歌,
// 后端仍执行了一次 POST /music/download?save_local=1&embed=1,耗时 22.86 秒、
// 重拉 18MB 并重写文件 —— 与随后的「切换歌曲卡住」时间窗完全重合。
//
// 根因:两处收藏路径(列表行 SongRow、播放条 PlayerContext)只判断了 source,
// 没有查 downloadedCopy,于是「收藏即缓存」变成了「收藏即重下」。
//
// 这个测试锁住:
//   A. 纯逻辑 favoriteNeedsServerSave:已下载(对象记录或布尔 true)不再下载,
//      未下载仍按既有语义下载,空歌不下载;
//   B. 静态门禁:两处入口都已接上判定,旧的无条件写法不得复活;
//   C. 既有语义不变:收藏的缓存动作不受 melodex_auto_download_on_play 开关影响
//      (纯函数里不得出现 loadAutoDownloadOnPlay)。
//
// 运行: node scripts/favoriteDownloadDedup.test.mjs (或 npm run test:favorite-dedup)

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { favoriteNeedsServerSave } from '../src/contexts/playerAutoDownload.js';

const failures = [];
const check = (fn, label) => {
  try {
    fn();
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
  }
};

const song = (overrides = {}) => ({ id: 'abc', source: 'netease', name: '测试歌', artist: '测试歌手', ...overrides });

// ---------------- A. 纯逻辑 ----------------
check(() => {
  assert.equal(
    favoriteNeedsServerSave(song(), () => true),
    false,
    '布尔查询返回 true(已下载)时不得再下载',
  );
  assert.equal(
    favoriteNeedsServerSave(song(), () => ({ relPath: 'x.flac' })),
    false,
    '拿到服务器副本记录时不得再下载',
  );
  assert.equal(
    favoriteNeedsServerSave(song(), () => false),
    true,
    '未下载时应保持「收藏即缓存」的既有行为',
  );
  assert.equal(
    favoriteNeedsServerSave(song(), () => undefined),
    true,
    '查询不到副本时按未下载处理(宁可缓存一次,不可误判成已存在)',
  );
  assert.equal(
    favoriteNeedsServerSave(song(), undefined),
    true,
    '没有 downloadedCopy 查询函数时保持原有下载行为',
  );
  assert.equal(favoriteNeedsServerSave(null, () => true), false, '空歌不得发起下载');
}, 'favoriteNeedsServerSave 纯逻辑');

// ---------------- B/C. 静态门禁 ----------------
const [songRow, playerContext, autoDownload] = await Promise.all([
  readFile(new URL('../src/components/SongRow.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/contexts/PlayerContext.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/contexts/playerAutoDownload.js', import.meta.url), 'utf8'),
]);

// 只剥掉整行注释与块注释;定向断言用的都是完整代码片段,不会被 // 误伤。
const stripComments = (code) => code
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

const songRowCode = stripComments(songRow);
const playerCode = stripComments(playerContext);

check(() => {
  assert.match(songRowCode, /favoriteNeedsServerSave\(rowSong, downloadedCopy\)/, '列表行收藏必须查服务器副本后再决定是否下载');
  assert.doesNotMatch(songRowCode, /if \(next && rowSong\.source !== 'local'\) \{/, '旧的「只看 source」无条件下载写法不得复活');
}, 'SongRow 收藏去重');

check(() => {
  assert.match(playerCode, /favoriteNeedsServerSave\(nowPlaying, downloadedCopy\)/, '播放条收藏必须查服务器副本后再决定是否下载');
  assert.doesNotMatch(playerCode, /if \(f\) saveToServer\(nowPlaying\)\.catch\(\(\) => \{\}\);/, '旧的「收藏即重下」写法不得复活');
}, 'PlayerBar 收藏去重');

check(() => {
  // 收藏缓存不受播放时自动下载开关影响(这是既有行为,修 bug 不得改动)。
  const fnBody = autoDownload.match(/export const favoriteNeedsServerSave[\s\S]*?\n\};/);
  assert.ok(fnBody, '必须存在 favoriteNeedsServerSave 实现');
  assert.doesNotMatch(fnBody[0], /loadAutoDownloadOnPlay|autoDownloadOnPlayPlan/, '收藏去重不得依赖播放自动下载开关');
}, '收藏语义不变');

if (failures.length > 0) {
  console.error(`favoriteDownloadDedup 契约测试失败 ${failures.length} 项:\n`);
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    'favoriteDownloadDedup 契约测试通过:已下载(对象/布尔)不再重复缓存、'
    + '未下载仍按既有语义缓存、收藏不受自动下载开关影响、'
    + 'SongRow 与 PlayerBar 两处入口均已接上去重判定且旧写法未复活。',
  );
}
