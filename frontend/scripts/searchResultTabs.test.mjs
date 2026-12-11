import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { availableResultTabs, resolveResultTab } from '../src/utils/resultTabs.mjs';

// 搜索结果分类门禁(2026-12,用户要求「搜索结果用 SegmentedWidget 切换
// 单曲/专辑/歌单,而不是平铺」)。
//
// ① 运行期:分类筛选/回退规则;
// ② 静态:找歌页真的接上了分段控件,三块内容都被当前分类守门
//   —— 只把 Segmented 摆上去、内容照旧平铺,是最容易出现的半成品。

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

const check = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
};

// ---------- ① 运行期 ----------

check('只有数量 > 0 的分类进入分段控件,顺序固定为 单曲→专辑→歌单', () => {
  assert.deepEqual(availableResultTabs({ songs: 67, albums: 8, playlists: 82 }), ['songs', 'albums', 'playlists']);
  assert.deepEqual(availableResultTabs({ songs: 0, albums: 0, playlists: 5 }), ['playlists']);
  assert.deepEqual(availableResultTabs({}), []);
  assert.deepEqual(availableResultTabs(), [], '缺省参数不得抛异常');
  // 脏数据(字符串/负数/NaN)不能撑出一个点不动的空分类
  assert.deepEqual(availableResultTabs({ songs: '12', albums: -1, playlists: NaN }), ['songs']);
});

check('选中的分类仍可用就保留,消失时回退到第一个有结果的分类', () => {
  const all = ['songs', 'albums', 'playlists'];
  assert.equal(resolveResultTab('playlists', all), 'playlists', '用户的选择必须保留');
  assert.equal(resolveResultTab('playlists', ['songs', 'albums']), 'songs', '选中的分类没结果时要回退');
  assert.equal(resolveResultTab('albums', ['playlists']), 'playlists');
  assert.equal(resolveResultTab('albums', []), 'songs', '全空时回「单曲」以渲染空状态');
  assert.equal(resolveResultTab(undefined, null), 'songs', '退化输入不得抛异常');
});

// ---------- ② 静态:找歌页接线 ----------

check('找歌页用 Segmented 切换三类结果,且分类声明齐全', () => {
  const download = stripComments(read('src/components/Download.js'));
  assert.match(download, /import Segmented from '\.\.\/ui\/Segmented'/, '缺少 Segmented 导入');
  assert.match(
    download,
    /const RESULT_TABS = \[[\s\S]*?value: 'songs'[\s\S]*?value: 'albums'[\s\S]*?value: 'playlists'[\s\S]*?\]/,
    'RESULT_TABS 必须按 单曲/专辑/歌单 声明三个分类',
  );
  assert.match(download, /label: '单曲'[\s\S]*?label: '专辑'[\s\S]*?label: '歌单'/);
  assert.match(
    download,
    /<Segmented[\s\S]*?value=\{activeResultTab\}[\s\S]*?onChange=\{setResultTab\}/,
    '分段控件必须绑定 activeResultTab / setResultTab',
  );
  assert.match(download, /label="搜索结果分类"/, '分段控件需要有可访问名称');
});

check('三块内容都由当前分类守门,不得继续平铺', () => {
  const download = stripComments(read('src/components/Download.js'));
  assert.match(
    download,
    /\{activeResultTab === 'playlists' && playlists\.length > 0 && \(\s*<div className="mb-5">\s*<SearchPlaylistRow playlists=\{playlists\} onOpen=\{onOpenPlaylist\}/,
    '歌单区必须只在歌单分类下渲染',
  );
  assert.match(
    download,
    /\{activeResultTab === 'albums' && albums\.length > 0 && \(\s*<div className="mb-5">\s*<SearchAlbumRow albums=\{albums\} onOpen=\{onOpenAlbum\}/,
    '专辑区必须只在专辑分类下渲染',
  );
  assert.match(download, /\{activeResultTab === 'songs'\s*&&/, '歌曲区必须只在单曲分类下渲染');

  // 反向断言:旧的"无条件平铺"写法不得复活。
  assert.doesNotMatch(download, /\n\s*\{playlists\.length > 0 && \(/, '歌单区不得再无条件平铺');
  assert.doesNotMatch(download, /\n\s*\{albums\.length > 0 && \(/, '专辑区不得再无条件平铺');
});

check('分类逻辑与门禁共用同一份实现', () => {
  const download = stripComments(read('src/components/Download.js'));
  assert.match(download, /from '\.\.\/utils\/resultTabs\.mjs'/, '分类规则必须来自 utils/resultTabs.mjs');
  assert.match(download, /availableResultTabs\(resultCounts\)/, '分类筛选必须走 availableResultTabs');
  assert.match(download, /resolveResultTab\(resultTab, resultTabValues\)/, '分类回退必须走 resolveResultTab');
});

console.log('搜索结果分类门禁通过');
