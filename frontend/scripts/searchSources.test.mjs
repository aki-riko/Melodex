// 找歌页「来源筛选」契约门禁。
//
// 需求(2026-12):搜索结果要能按来源平台筛选(Combobox)。
//
// 这条门禁锁三件事:
//   ① 纯逻辑:来源列表归一化/稳定键/勾选切换/存储读写(运行期,真跑函数);
//   ② 接线:四条搜索请求都必须带上 sources —— 只改一条会变成"单曲筛了、
//      歌单没筛"的半成品,界面看着对、结果却混着别的平台;
//   ③ 默认行为不变:空选择 = 不传 sources(后端按内置默认扇出),与加控件之前
//      逐字节一致;且「清缓存重搜」必须带上 sources,否则子集缓存清不掉。
//
// 运行: node scripts/searchSources.test.mjs  (或 npm run test:search-sources)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SEARCH_SOURCES_STORAGE_KEY,
  normalizeSearchSources,
  readSearchSources,
  searchSourcesKey,
  toggleSearchSource,
  writeSearchSources,
} from '../src/utils/searchSources.js';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(here, '..');
const read = (rel) => readFileSync(join(frontendRoot, rel), 'utf8');

// 与其它门禁一致:静态断言只认**代码形态**。这里不再做整块"剥注释"——
// musicdl.js 的注释里有一句 `/auth/*`(行注释中的 `/*`),naive 的非贪婪块注释
// 正则会把从那里到下一个 `*/` 的整段代码吃掉,连 searchMusic 都被"剥"没了。
// 下面的断言串都足够具体(带引号/完整调用形态),不会命中说明文字。
const downloadSrc = read('src/components/Download.js');

// ---------- ① 纯逻辑(运行期) ----------

assert.deepEqual(
  normalizeSearchSources([' Netease ', 'qq', 'netease', '', null, 'QQ']),
  ['netease', 'qq'],
  '必须去空白、转小写、去重,并丢掉空值',
);
assert.deepEqual(normalizeSearchSources('netease'), [], '非数组输入按空处理(默认来源)');
assert.deepEqual(normalizeSearchSources(undefined), [], 'undefined 按空处理');

assert.equal(
  searchSourcesKey(['qq', 'netease']),
  searchSourcesKey(['netease', 'qq']),
  '勾选顺序不同但集合相同,稳定键必须一致(否则同一组源会重复搜索)',
);
assert.equal(searchSourcesKey([]), '', '空选择(默认来源)的键是空串');
assert.equal(searchSourcesKey(null), '', '脏输入不得抛错');

assert.deepEqual(toggleSearchSource([], 'netease'), ['netease'], '首次勾选应选中该源');
assert.deepEqual(
  toggleSearchSource(['netease', 'qq'], 'QQ'),
  ['netease'],
  '再次勾选(大小写不同)应取消该源',
);
assert.deepEqual(
  toggleSearchSource(['netease'], 'netease'),
  [],
  '取消最后一个源应回到默认来源(空数组),而不是残留空对象',
);

// 存储读写:用假 storage,避免依赖浏览器。
const fakeStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
    dump: () => map,
  };
};

{
  const storage = fakeStorage();
  writeSearchSources(['netease', 'qq'], storage);
  assert.ok(storage.getItem(SEARCH_SOURCES_STORAGE_KEY), '必须写入约定的存储键');
  assert.deepEqual(readSearchSources(storage), ['netease', 'qq'], '写进去的必须能读回来');

  writeSearchSources([], storage);
  assert.equal(storage.getItem(SEARCH_SOURCES_STORAGE_KEY), null,
    '空选择必须清除存储键(语义 = 默认来源)');
  assert.deepEqual(readSearchSources(storage), [], '空存储读出空数组');
}

{
  const storage = fakeStorage();
  storage.setItem(SEARCH_SOURCES_STORAGE_KEY, '{不是合法 JSON');
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(readSearchSources(storage), [], '脏存储必须降级为默认来源,不得抛错');
  } finally {
    console.warn = originalWarn;
  }
}

{
  const throwing = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('blocked'); },
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(readSearchSources(throwing), [], '存储不可用(隐私模式)时读取不得抛错');
    assert.doesNotThrow(() => writeSearchSources(['netease'], throwing),
      '存储配额异常时保存不得抛错(只影响下次记忆)');
  } finally {
    console.warn = originalWarn;
  }
}

// ---------- ② 接线:四条搜索请求都带 sources ----------

assert.match(
  downloadSrc,
  /const searchSongsLyricsAndAlbums = async \(keyword, sources = \[\]\)/,
  '组合搜索必须接收 sources 参数',
);

const combinedStart = downloadSrc.indexOf('const searchSongsLyricsAndAlbums');
const combinedEnd = downloadSrc.indexOf('const SORT_OPTIONS', combinedStart);
assert.ok(combinedStart > 0 && combinedEnd > combinedStart, '找不到组合搜索函数体');
const combinedBody = downloadSrc.slice(combinedStart, combinedEnd);

const searchMusicCalls = [...combinedBody.matchAll(/searchMusic\([\s\S]*?\)/g)].map((m) => m[0]);
assert.equal(searchMusicCalls.length, 4,
  '组合搜索应发 4 条请求(song / playlist / lyric / album);数量变了要先核对这里');
const missingSources = searchMusicCalls.filter((call) => !/\bsources\b/.test(call));
assert.deepEqual(missingSources, [],
  '每条 searchMusic 都必须传 sources —— 漏一条就是"某一类结果没被筛选"的半成品');

assert.match(
  downloadSrc,
  /searchQueryKey = \(keyword, nonce = 0, sourcesKey = ''\)/,
  'queryKey 必须接收 sourcesKey(否则换来源会沿用旧来源的缓存)',
);
assert.match(
  downloadSrc,
  /searchQueryKey\(query, searchNonce, sourcesKey\)/,
  '搜索 query 的 key 必须带上 sourcesKey',
);
assert.match(
  downloadSrc,
  /searchSongsLyricsAndAlbums\(query, searchSources\)/,
  '搜索请求必须把当前来源选择传下去',
);

// 慢源补齐的身份也要含来源:换来源 = 新一次搜索,不能继承上一轮的补拉计数。
assert.match(
  downloadSrc,
  /const searchIdentity = `\$\{query\}\\u0000\$\{searchNonce\}\\u0000\$\{sourcesKey\}`/,
  'pendingSources 轮询身份必须包含 sourcesKey',
);

// 清缓存必须带 sources:后端按来源集合分别缓存 24h。
assert.match(
  downloadSrc,
  /clearSearchCache\(k, \{ types, sources: searchSources \}\)/,
  '「清理缓存重搜」必须带上当前来源选择,否则只清了默认来源那一行',
);

// 默认行为:空选择不传 sources(后端默认扇出)。searchMusic 的 sources 默认值必须是 []。
const musicdlSrc = read('src/services/musicdl.js');
assert.match(
  musicdlSrc,
  /export const searchMusic = async \(keyword, \{ type = 'song', sources = \[\]/,
  'searchMusic 的 sources 默认值必须是空数组(默认来源 = 不传参数)',
);
assert.match(
  musicdlSrc,
  /export const getSources = async \(\) => \{[\s\S]*?\/api\/v1\/sources/,
  '前端必须从后端 /api/v1/sources 读取源清单,不在本地抄一份',
);
assert.match(
  downloadSrc,
  /useState\(\(\) => readSearchSources\(\)\)/,
  '初始来源选择必须从设备存储读取',
);
assert.match(
  downloadSrc,
  /useEffect\(\(\) => \{ writeSearchSources\(searchSources\); \}, \[searchSources\]\)/,
  '来源选择变化必须持久化',
);

// ---------- ③ Combobox 真的渲染并接线 ----------

const searchPaneStart = downloadSrc.indexOf('const SearchPane = ({');
const searchPaneEnd = downloadSrc.indexOf('// ===== 页面 =====', searchPaneStart);
assert.ok(searchPaneStart > 0 && searchPaneEnd > searchPaneStart, '找不到 SearchPane 组件体');
const searchPaneBody = downloadSrc.slice(searchPaneStart, searchPaneEnd);

assert.match(searchPaneBody, /<Combobox/, '找歌页必须渲染 Combobox(来源筛选)');
assert.match(searchPaneBody, /value=\{selectedSources\}/, 'Combobox 的当前值必须来自页面状态');
assert.match(searchPaneBody, /onChange=\{onSourcesChange\}/, 'Combobox 的选择必须回写到页面');
assert.match(searchPaneBody, /allLabel="默认来源"/, '默认档的文案必须说明是"默认来源"');

const comboboxSrc = read('src/ui/Combobox.js');
assert.match(comboboxSrc, /role="option"/, '下拉项必须是 role=option');
assert.match(comboboxSrc, /aria-selected=\{selected\}/, '下拉项必须暴露选中态');
assert.match(comboboxSrc, /role="listbox"/, '面板必须是 role=listbox(不是 menu)');
assert.match(comboboxSrc, /scroll-area/, '可滚面板必须挂统一滚动条类');

// ---------- ④ 全部可选的源都必须有中文全称 ----------

const labelsSrc = read('src/utils/sourceLabels.js');
for (const source of ['fivesing', 'jamendo', 'joox', 'apple']) {
  assert.match(
    labelsSrc,
    new RegExp(`\\b${source}:\\s*'`),
    `来源筛选会列出 ${source},但 sourceLabels 没登记全称 —— Combobox 会直接显示原始键名`,
  );
}

console.log('search sources tests passed');
