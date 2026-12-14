import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectionKey, mergeCollections } from '../src/utils/searchCollections.mjs';

// 歌单查找门禁(2026-12,用户报「需要一个查找歌单的功能」)。
//
// 后端其实早就支持 /api/v1/search?type=playlist(网易/QQ/酷狗/酷我/咪咕五源),
// 但前端从未调用过 —— 这类「后端能力已存在、前端少接一根线」的缺口,
// 构建、类型检查和既有单测都不会报。这里同时锁三件事:
//   ① 合并逻辑(运行期):去重、脏数据、不修改入参;
//   ② 前端真的发请求 / 渲染 / 能打开详情 / 清缓存带上 playlist;
//   ③ 后端按源排序对歌单同样生效(歌单与专辑共用一套)。

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');

const check = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
};

// ---------- ① 运行期:去重合并 ----------

check('mergeCollections 按 source+id 去重且保留第一次出现的对象', () => {
  const netease = { source: 'netease', id: '10', name: 'A' };
  const qq = { source: 'qq', id: '20', name: 'B' };
  const qqDup = { source: 'qq', id: '20', name: 'B(dup)' };
  const sameIdOtherSource = { source: 'kugou', id: '10', name: 'C' };
  const inputA = [netease, qq];
  const inputB = [qqDup, sameIdOtherSource];

  const merged = mergeCollections(inputA, inputB);

  assert.deepEqual(merged, [netease, qq, sameIdOtherSource]);
  assert.equal(merged[0], netease, '必须保留第一次出现的对象,而不是后到的重复项');
  assert.equal(inputA.length, 2, '不得修改入参数组');
  assert.equal(inputB.length, 2, '不得修改入参数组');
});

check('mergeCollections 丢弃缺 source/id 的脏数据且容忍非数组', () => {
  const valid = { source: 'qq', id: '1', name: 'ok' };
  const merged = mergeCollections(
    [valid, { source: 'qq', name: 'no-id' }, { id: '2', name: 'no-source' }, null],
    null,
    undefined,
    'not-an-array',
  );
  assert.deepEqual(merged, [valid]);
  assert.deepEqual(mergeCollections(), []);
});

check('collectionKey 会 trim 空白(避免同一歌单被判成两张)', () => {
  assert.equal(collectionKey({ source: ' qq ', id: ' 20 ' }), collectionKey({ source: 'qq', id: '20' }));
  assert.equal(collectionKey({ source: '', id: '1' }), '');
  assert.equal(collectionKey({ source: 'qq', id: '' }), '');
  assert.equal(collectionKey(null), '');
});

// ---------- ② 前端接线 ----------

check('找歌页并发发起 type=playlist 搜索并合并结果', () => {
  const download = read('src/components/Download.js');
  assert.match(
    download,
    /searchMusic\(query, \{ type: 'playlist', sources, skipWarm: true \}\)/,
    '找歌页没有发起 type=playlist 请求 —— 后端 capability 接不上界面',
  );
  assert.match(
    download,
    /mergeCollections\(playlistData\?\.playlists, songData\?\.playlists\)/,
    '关键词搜索与链接解析两路歌单没有合并去重',
  );
  assert.match(
    download,
    /const hasResults = songs\.length > 0 \|\| albums\.length > 0 \|\| playlists\.length > 0/,
    '只有歌单命中时不能被判成“没有结果”',
  );
});

check('搜索结果渲染歌单区并可打开歌单详情', () => {
  const download = read('src/components/Download.js');
  assert.match(
    download,
    /<SearchPlaylistRow playlists=\{playlists\} onOpen=\{onOpenPlaylist\}/,
    '搜索结果没有渲染 SearchPlaylistRow',
  );
  assert.match(download, /onOpenPlaylist=\{setOpenPlaylist\}/, '歌单卡片点击没有接到详情状态');
  assert.match(download, /tab === 'search' && openPlaylist/, '搜索页缺少歌单详情分支');
  assert.match(download, /backLabel="返回搜索结果"/, '从搜索进入的歌单详情返回文案必须指向搜索结果');
  assert.match(download, /contextLabel="歌单"/, '从搜索进入的歌单详情不应标成“推荐歌单”');
});

check('清搜索缓存包含 playlist 类型', () => {
  const download = read('src/components/Download.js');
  assert.match(
    download,
    /\['song', 'lyric', 'album', 'playlist'\]/,
    '清缓存没有带 playlist —— 歌单结果会继续吃 24h 缓存,看起来像“改了没生效”',
  );
});

check('歌单/专辑共用一套组件且为单列行平铺', () => {
  const playlistRow = read('src/components/SearchPlaylistRow.js');
  const albumRow = read('src/components/SearchAlbumRow.js');
  const collectionRow = read('src/components/SearchCollectionRow.js');
  assert.match(playlistRow, /SearchCollectionRow/, '歌单区应复用 SearchCollectionRow');
  assert.match(playlistRow, /title="匹配到的歌单"/);
  assert.match(albumRow, /SearchCollectionRow/, '专辑区也应复用 SearchCollectionRow');
  assert.match(albumRow, /sectionId="search-albums"/);
  // 2026-12 用户要求「专辑和歌单改成和单曲一样平铺」,口径确认为**单列行**:
  // 40×40 封面 + 标题 + 来源/曲目数,与歌曲行同一套视觉语言;全量展示。
  // (中间曾短暂实现过自适应网格,用户明确要单列行,门禁锁定单列。)
  assert.match(
    collectionRow,
    /grid w-full grid-cols-\[minmax\(0,1fr\)_auto\]/,
    '专辑/歌单必须为单列行(与歌曲行同款列表),不再是网格卡片',
  );
  assert.match(
    collectionRow,
    /space-y-0\.5/,
    '列表容器必须用 space-y-0.5(与歌曲列表同一套入场动画/屏外跳过渲染)',
  );
  assert.doesNotMatch(
    collectionRow,
    /slice\(0,/,
    '必须全量展示,不得截取前 N 张',
  );
  assert.doesNotMatch(
    collectionRow,
    /ScrollRow|grid-cols-2/,
    '不得回到横向轮播或多列网格',
  );
});

// ---------- ③ 后端排序 ----------

check('后端按源排序对 playlist 生效且不重排 song 响应里的歌单', () => {
  const jsonApi = read('../backend/internal/web/json_api.go');
  assert.match(
    jsonApi,
    /resp\.Type != "album" && resp\.Type != "playlist"/,
    'applyCollectionSourcePreference 没有覆盖 playlist 类型',
  );
  assert.doesNotMatch(
    jsonApi,
    /func applyAlbumSourcePreference/,
    '旧的专辑专用排序函数名仍在,歌单会漏掉排序',
  );
});
