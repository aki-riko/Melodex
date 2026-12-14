// 搜索补全与「当前页过滤」的纯逻辑契约测试。
//
// 这些断言锁的是用户 2026-11 报的三件事：
//   ① 搜索完全没有补全 → 补全必须来自平台权威接口（不是只翻本地历史）；
//   ② 其他页面的搜索应该对应「当前歌单」→ 页内过滤的匹配规则；
//   ③ 同一个词再搜一次没反应 → 搜索 key 必须随提交次数变化。
//
// 不发网络请求、不渲染 React：只测能脱离环境验证的纯函数。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(here, '..');
const read = (rel) => readFileSync(join(frontendRoot, rel), 'utf8');

// ---------- ① 补全：整理/去重/排序 ----------

// toSuggestTerms / resolveSuggestionKey 在组件文件里，但都是纯函数。
// 直接导入会把 React 拉进来（本仓测试跑在 node 下没有 JSX 转译），
// 所以这里复刻同一套规则并**同时断言源码里用的是这套规则**。
const normalizeSuggestName = (value) => String(value || '')
  .toLowerCase()
  .replace(/[\s()[\]（）【】·•.,，、\-—_/\\]/g, '');

const toSuggestTerms = (data) => {
  const out = [];
  const seen = new Set();
  const push = (term) => {
    const name = String(term?.name || '').trim();
    if (!name) return;
    const key = normalizeSuggestName(name);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ ...term, name, key });
  };
  for (const term of data?.terms || []) {
    push({ kind: term?.kind || 'song', name: term?.name, detail: String(term?.detail || '').trim() });
  }
  for (const song of data?.songs || []) {
    push({ kind: 'song', name: song?.name, detail: String(song?.artist || '').trim() });
  }
  for (const keyword of data?.keywords || []) {
    push({ kind: 'history', name: keyword, detail: '' });
  }
  return out;
};

const terms = toSuggestTerms({
  terms: [
    { kind: 'song', name: '晴天', detail: '周杰伦' },
    { kind: 'album', name: '晴天', detail: '周杰伦' }, // 同名不同类 → 必须合并
    { kind: 'singer', name: '周杰伦', detail: '' },
  ],
  songs: [{ name: '晴天', artist: '周杰伦' }], // 与补全项重复 → 合并
  keywords: ['晴天 周杰伦'],
});
assert.deepEqual(
  terms.map((t) => t.name), ['晴天', '周杰伦', '晴天 周杰伦'],
  '补全项按「结构化词条 → 缓存歌曲 → 纯关键词」排序且同名字合并',
);
assert.equal(terms[0].detail, '周杰伦', '补全项要带副标题（歌手名）');

// 源文件必须真的用这套规则（防止以后改坏而测试仍在断言副本）
const suggestSrc = read('src/components/SearchSuggestions.js');
assert.match(suggestSrc, /export function toSuggestTerms/, 'toSuggestTerms 必须仍是纯函数导出');
assert.match(suggestSrc, /const seen = new Set\(\)/, '必须按名字去重');
assert.match(suggestSrc, /SUGGEST_DEBOUNCE_MS = 180/, '必须去抖，否则每敲一个字都打上游');
assert.match(suggestSrc, /requestSeq/, '必须丢弃陈旧响应（快速输入时后发先至会显示旧结果）');
assert.match(suggestSrc, /controller\.abort\(\)/, '卸载/换词时必须中断在途请求');

// ---------- 键盘导航规则 ----------

// 与组件里同一套规则（resolveSuggestionKey 也是纯函数，同样因为 node 下没有
// JSX 转译而不能直接 import，用复刻 + 源码断言的方式锁住）。
const suggestionMenuCount = (query, terms) => {
  if (!String(query || '').trim()) return 0;
  return 1 + (Array.isArray(terms) ? terms.length : 0);
};

const pickSuggestionName = ({ query, terms, activeIndex } = {}) => {
  const trimmed = String(query || '').trim();
  const list = Array.isArray(terms) ? terms : [];
  const index = Number(activeIndex);
  if (Number.isFinite(index) && index >= 1) {
    const name = String(list[index - 1]?.name || '').trim();
    if (name) return name;
  }
  return trimmed;
};

const resolveSuggestionKey = (event, { itemCount, activeIndex, composing = false } = {}) => {
  const key = event?.key;
  if (key === 'Escape') return { handled: true, action: 'close' };
  if (key === 'Enter' && (composing || event?.nativeEvent?.isComposing)) {
    return { handled: false, action: 'none' };
  }
  if (key === 'ArrowDown' && itemCount > 0) {
    return { handled: true, action: 'focus', nextIndex: (activeIndex + 1) % itemCount };
  }
  if (key === 'ArrowUp' && itemCount > 0) {
    return { handled: true, action: 'focus', nextIndex: activeIndex <= 0 ? itemCount - 1 : activeIndex - 1 };
  }
  if (key === 'Enter' && activeIndex >= 0 && activeIndex < itemCount) {
    return { handled: true, action: 'pick', nextIndex: activeIndex };
  }
  return { handled: false, action: 'none' };
};

assert.deepEqual(
  resolveSuggestionKey({ key: 'ArrowDown' }, { itemCount: 3, activeIndex: 2 }),
  { handled: true, action: 'focus', nextIndex: 0 },
  '↓ 在末项回环到首项',
);
assert.deepEqual(
  resolveSuggestionKey({ key: 'ArrowUp' }, { itemCount: 3, activeIndex: 0 }),
  { handled: true, action: 'focus', nextIndex: 2 },
  '↑ 在首项回环到末项',
);
assert.deepEqual(
  resolveSuggestionKey({ key: 'Escape' }, { itemCount: 3, activeIndex: 0 }),
  { handled: true, action: 'close' },
  'Esc 收起',
);
assert.deepEqual(
  resolveSuggestionKey({ key: 'Enter', nativeEvent: { isComposing: true } }, { itemCount: 3, activeIndex: 1 }),
  { handled: false, action: 'none' },
  '中文输入法上屏回车不能当成选中建议',
);
assert.deepEqual(
  resolveSuggestionKey({ key: 'Enter' }, { itemCount: 3, activeIndex: 1 }),
  { handled: true, action: 'pick', nextIndex: 1 },
  'Enter 在有高亮项时选中它',
);
assert.deepEqual(
  resolveSuggestionKey({ key: 'Enter' }, { itemCount: 3, activeIndex: -1 }),
  { handled: false, action: 'none' },
  '没有高亮项时 Enter 交给表单提交（搜输入框里的词）',
);

// ---------- ② 页内过滤的匹配规则 ----------

const normalize = (value) => String(value ?? '')
  .toLowerCase()
  .replace(/[\s()（）[\]【】·•.,，、\-—_/\\'"“”‘’《》<>|:：;；!！?？]+/g, '');

const songMatchesFilter = (song, rawQuery) => {
  const tokens = String(rawQuery || '').trim().toLowerCase().split(/\s+/).map(normalize).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = normalize([
    song?.name, song?.artist, song?.album,
    song?.extra && typeof song.extra === 'object' ? song.extra.lyric_match : '',
  ].join(' '));
  return tokens.every((token) => haystack.includes(token));
};

const songs = [
  { name: '晴天', artist: '周杰伦', album: '叶惠 美' },
  { name: '稻香', artist: '周杰伦', album: '魔杰座' },
  { name: 'Never Gonna Give You Up', artist: 'Rick Astley', album: '' },
  { name: '晴天 (Live)', artist: '周玥', album: '' },
];

assert.equal(songMatchesFilter(songs[0], '晴天'), true, '按歌名匹配');
assert.equal(songMatchesFilter(songs[0], '周杰伦'), true, '按歌手匹配');
assert.equal(songMatchesFilter(songs[0], '叶惠美'), true, '专辑名忽略空格匹配');
assert.equal(songMatchesFilter(songs[1], '晴天'), false, '不相关的歌不能命中');
assert.equal(songMatchesFilter(songs[0], ''), true, '空关键词不过滤');
assert.equal(songMatchesFilter(songs[0], '   '), true, '纯空白不过滤');
assert.equal(songMatchesFilter(songs[2], 'never gonna'), true, '英文忽略大小写且支持多词');
assert.equal(songMatchesFilter(songs[2], 'NEVER ASTLEY'), true, '多个词命中不同字段');
assert.equal(songMatchesFilter(songs[0], '晴天 周杰伦'), true, '歌名+歌手组合命中');
assert.equal(songMatchesFilter(songs[0], '晴天 稻香'), false, '每个词都必须命中');
assert.equal(songMatchesFilter({ name: 'x', extra: { lyric_match: '故事的小黄花' } }, '小黄花'), true,
  '歌词命中片段也参与过滤（与找歌页一致）');

// 过滤结果是原来数组的子集（顺序保持），播放队列才不会乱序
const filtered = songs.filter((s) => songMatchesFilter(s, '周杰伦'));
assert.deepEqual(filtered.map((s) => s.name), ['晴天', '稻香'], '过滤保持原顺序');

// 源文件必须真的是"过滤而非重排/重查"
const filterSrc = read('src/hooks/useSongFilter.js');
assert.match(filterSrc, /\.filter\(\(song\) => songMatchesFilter/, '必须是本地 filter');
assert.match(filterSrc, /tokens\.every/, '多词必须是"全部命中"而不是"任一命中"');

// ---------- ③ 同一个词再搜一次必须真的重查 ----------

const downloadSrc = read('src/components/Download.js');
assert.match(
  downloadSrc,
  /searchNonce/,
  '必须有 searchNonce：否则同一个词再次提交时 setQuery 值相同 → React bail out → 不发请求',
);
assert.match(
  downloadSrc,
  /searchQueryKey\(query, searchNonce, sourcesKey\)/,
  'searchNonce（以及来源集合 sourcesKey）必须参与 query key，才能让"再搜一次"成为新查询',
);
assert.match(
  downloadSrc,
  /setSearchNonce\(\(n\) => n \+ 1\)/,
  '每次提交都要递增 nonce',
);
assert.doesNotMatch(
  downloadSrc,
  /if \(k !== query\) \{\s*queryClient\.removeQueries[\s\S]{0,200}?setQuery\(k\);\s*return;\s*\}\s*await queryClient\.invalidateQueries/,
  '清缓存后也必须递增 nonce，不能只 invalidate（旧 key 仍会被缓存挡住）',
);

// staleTime 仍然要保留：它保护的是"切页回来别重搜"，与"手动再搜"是两件事
assert.match(downloadSrc, /staleTime: 5 \* 60 \* 1000/, 'staleTime 不应被移除（切页回来仍复用结果）');

// ---------- TopBar：页内过滤优先，且保留全网入口 ----------

const topBarSrc = read('src/components/TopBar.js');
assert.match(topBarSrc, /usePageSearchFilter/, 'TopBar 必须读取当前页注册的过滤器');
assert.match(topBarSrc, /pageFilterActive/, '必须有"当前页过滤"分支');
assert.match(
  topBarSrc,
  /runGlobalSearch/,
  '页内过滤时必须保留显式的全网搜索入口（能力不能丢）',
);
assert.match(
  topBarSrc,
  /enabled: open && Boolean\(query\) && !pageFilterActive/,
  '页内过滤时不该再请求上游补全（那些全网歌名在本列表里搜不到，会误导）',
);
assert.match(topBarSrc, /搜索当前列表/, '占位符要说明是在当前列表里搜');

// 表单提交不能因为"有高亮项"就 return —— 那会让鼠标点搜索按钮完全没反应
assert.doesNotMatch(
  topBarSrc,
  /e\.preventDefault\(\);\s*if \(activeIndex >= 0\) return;/,
  '表单提交必须总是搜输入框里的词（否则下拉开着时有高亮项就点不动）',
);

// ★ 2026-12(用户报「搜索跳转还非常魔怔，有的地方不应该有搜索框比如首页」):
//   顶部搜索框只应在「当前页注册了列表过滤器」时渲染 —— 它现在只负责筛当前列表，
//   首页 / 设置 / 帮助 / 找歌页本身这些没有可筛列表的页面必须不出现搜索框。
//   移动端仍保留一条 lg:hidden 的 logo 窄栏来承担 --safe-top。
assert.match(
  topBarSrc,
  /if \(!pageFilterActive\) \{[\s\S]{0,600}?lg:hidden/,
  '没有列表过滤器的页面（首页等）不得再渲染搜索框；移动端只保留承担安全区的 logo 窄栏',
);

// 切换页面 / 歌单 = 换了一个过滤器实例：必须清掉上一页残留的过滤词，
// 否则新歌单会被上一页的词直接筛成空，看起来就是"搜索状态乱跳"。
assert.match(
  topBarSrc,
  /lastFilterRef\.current !== pageFilter/,
  '页面过滤器换实例时必须清空输入并重置筛选（否则切歌单后会被上一页的搜索词过滤）',
);

// 「全网搜」那一行高亮后按回车必须真的跳转 —— 补全在过滤模式下是关闭的，
// 那条是唯一的键盘外跳路径；此前只取补全词条，回车等于没反应。
assert.match(
  topBarSrc,
  /activeIndex === suggestionTerms\.length\) runGlobalSearch/,
  '高亮「全网搜」按回车必须跳转到找歌页（鼠标点才有用是缺陷）',
);

// ---------- 页内过滤必须真的接进「列表 + 播放队列」 ----------
//
// 四页统一用 usePageSongFilter（一行搞定 state + 注册 + 过滤结果），
// 逐页断言，避免"只接了某几页"或"某页忘了播放队列"。

const PAGES = [
  {
    name: '我的歌单',
    file: 'src/components/MyPlaylist.js',
    options: /label:\s*currentName/,
    reset: /resetKey:\s*collectionId/,
    emptyHint: /没有匹配的歌曲/,
  },
  {
    name: '最近播放',
    file: 'src/components/RecentlyPlayed.js',
    options: /label:\s*'最近播放'/,
    reset: /resetKey:\s*user\?\.id/,
    emptyHint: /没有匹配的播放记录/,
  },
  {
    name: '已下载',
    file: 'src/components/LocalMusic.js',
    options: /label:\s*'已下载'/,
    reset: null,
    emptyHint: /没有匹配的已下载歌曲/,
  },
  {
    name: '离线音乐',
    file: 'src/components/OfflineMusic.js',
    options: /label:\s*'离线音乐'/,
    reset: /resetKey:\s*userId/,
    emptyHint: /没有匹配的本机缓存/,
  },
];

for (const page of PAGES) {
  const src = read(page.file);
  assert.match(src, /usePageSongFilter\(/, `${page.name}必须接入页内过滤`);
  assert.match(src, page.options, `${page.name}的占位词要给出列表名`);
  if (page.reset) {
    assert.match(src, page.reset, `${page.name}必须提供 resetKey（换歌单/换账号要清空过滤词）`);
  }
  assert.match(src, page.emptyHint, `${page.name}过滤无结果时要有明确提示`);
  assert.match(src, /filter\.reset/, `${page.name}过滤无结果要给一键清除`);
}

// 播放队列必须用过滤结果 —— 但四页写法不同，逐个按真实形态断言。
//
// ★ 只断言「文件里出现过 filter.filtered」是不够的：渲染列表本身就用了它，
//   把队列改回全量照样"出现过"，突变测不出来（本鱼踩过一次）。
// ★ 也不能一律断言 `play(s, filter.filtered)`：离线页把逻辑收在 handlePlay 里，
//   LocalMusic 里还有一个"专辑详情"子视图用它自己的 songs，本来就该自洽。
const QUEUE_ASSERTIONS = [
  {
    name: '我的歌单',
    file: 'src/components/MyPlaylist.js',
    patterns: [
      [/onPlay=\{\(s\)\s*=>\s*play\(s,\s*filter\.filtered\)\}/, '行内播放队列'],
      [/onClick=\{\(\)\s*=>\s*filter\.filtered\.length\s*&&\s*play\(filter\.filtered\[0\],\s*filter\.filtered\)\}/, '播放全部队列'],
    ],
  },
  {
    name: '最近播放',
    file: 'src/components/RecentlyPlayed.js',
    patterns: [
      [/onPlay=\{\(s\)\s*=>\s*play\(s,\s*filter\.filtered\)\}/, '行内播放队列'],
      [/onClick=\{\(\)\s*=>\s*filter\.filtered\.length\s*&&\s*play\(filter\.filtered\[0\],\s*filter\.filtered\)\}/, '播放全部队列'],
    ],
  },
  {
    name: '已下载',
    file: 'src/components/LocalMusic.js',
    patterns: [
      [/onPlay=\{\(s\)\s*=>\s*play\(s,\s*filter\.filtered\)\}/, '行内播放队列'],
      [/onClick=\{\(\)\s*=>\s*filter\.filtered\.length\s*&&\s*play\(filter\.filtered\[0\],\s*filter\.filtered\)\}/, '播放全部队列'],
    ],
  },
  {
    name: '离线音乐',
    file: 'src/components/OfflineMusic.js',
    // 离线页用 handlePlay 封装（record → song 的转换只在那一处）
    patterns: [
      [/const handlePlay = \(record\) => \{ play\(toSong\(record\), filter\.filtered\); \}/, 'handlePlay 队列'],
      [/onClick=\{\(\)\s*=>\s*filter\.filtered\.length\s*&&\s*play\(filter\.filtered\[0\],\s*filter\.filtered\)\}/, '播放全部队列'],
    ],
  },
];

for (const entry of QUEUE_ASSERTIONS) {
  const src = read(entry.file);
  for (const [pattern, label] of entry.patterns) {
    assert.match(
      src,
      pattern,
      `${entry.name}的${label}必须是过滤后的列表（否则播完一首会混进没显示的歌）`,
    );
  }
}

// 我的歌单额外锁定一句：播放队列确实用了 filter.filtered 而不是 songs
const playlistSrc = read('src/components/MyPlaylist.js');
assert.match(
  playlistSrc,
  /onPlay=\{\(s\) => play\(s, filter\.filtered\)\}/,
  '歌单页播放队列必须是过滤后的列表',
);

// 「已下载」的专辑视图也必须跟着过滤，否则筛完歌曲视图还留着一堆专辑
const localSrc = read('src/components/LocalMusic.js');
assert.match(localSrc, /filteredAlbums/, '专辑视图必须使用过滤后的分组');
assert.match(
  localSrc,
  /groupByAlbum\(filter\.filtered\)/,
  '专辑视图要按过滤后的曲目重新分组',
);
assert.match(
  localSrc,
  /filteredAlbums\.map/,
  '渲染必须用 filteredAlbums（原来用的是全量 albums）',
);

// 「离线音乐」渲染的是 OfflineRow(record)，过滤必须回到 records 上，
// 否则拿到的是 song 对象、丢 key/size，行会渲染不出来。
const offlineSrc = read('src/components/OfflineMusic.js');
assert.match(offlineSrc, /filteredRecords/, '离线页必须按 record 过滤（不能拿 song 对象直接渲染）');
assert.match(offlineSrc, /filteredRecords\.map/, '渲染必须用 filteredRecords');
assert.match(
  offlineSrc,
  /songIdentityKey\(toSong\(record\)\)/,
  'record → song 的身份键映射必须与过滤侧一致',
);

// hook 自身：四页共用一份，不允许页面再自己拼 state + 注册
const hookSrc = read('src/hooks/useSongFilter.js');
assert.match(hookSrc, /export function usePageSongFilter/, '必须提供一站式 usePageSongFilter');
assert.match(hookSrc, /useRegisterPageSearchFilter\(/, 'hook 内部负责注册，页面不该重复写');
assert.match(hookSrc, /resetKey/, '必须支持 resetKey（换歌单/换账号清空过滤词）');

// ---------- ④ 两处搜索框都必须真的接上补全 ----------
//
// ★ 真实缺陷（用户 2026-11-28 报「补全只在这里做了，底下搜索页面的搜索框
//   完全没用上」）：SearchSuggestions.js 的文件头一直写着「TopBar 与 Download
//   共用一份实现」，但 Download 页只 `import` 了别的组件，**从来没调用过**
//   useSearchSuggestions —— 顶栏有联想，找歌页自己的搜索框一个字都没有。
//   这正是本仓反复出现的「只修好一边」。静态门禁锁死两处都在接线。

// 先锁住共用规则本身（这是两处下标换算的唯一真相）。
assert.equal(suggestionMenuCount('晴天', []), 1, '空补全时下拉只有「搜索当前词」一条');
assert.equal(suggestionMenuCount('晴天', [{ name: '晴天' }, { name: '稻香' }]), 3, '0 号是当前词 + 补全项');
assert.equal(suggestionMenuCount('', [{ name: '晴天' }]), 0, '空输入不该有「全网搜索型」下拉');
assert.equal(suggestionMenuCount('   ', [{ name: '晴天' }]), 0, '纯空白同样视为空输入');

assert.equal(
  pickSuggestionName({ query: ' 晴天 ', terms: [{ name: '晴天' }], activeIndex: -1 }),
  '晴天',
  '没有高亮项时搜输入框里的词（去掉首尾空白）',
);
assert.equal(
  pickSuggestionName({ query: '晴天', terms: [{ name: '晴天' }, { name: '稻香'}], activeIndex: 2 }),
  '稻香',
  'index>=1 取补全项 index-1',
);
assert.equal(
  pickSuggestionName({ query: '晴天', terms: [{ name: '晴天' }], activeIndex: 0 }),
  '晴天',
  '0 号取当前输入',
);
assert.equal(
  pickSuggestionName({ query: '晴天', terms: [], activeIndex: 5 }),
  '晴天',
  '高亮项越界时回退到当前输入（不能变成搜索 undefined）',
);
assert.equal(
  pickSuggestionName({ query: '晴天', terms: [{ name: '  ' }], activeIndex: 1 }),
  '晴天',
  '补全项名字为空时回退到当前输入',
);

// 源码里这两条规则必须是**导出且两处共用**的。
assert.match(suggestSrc, /export function suggestionMenuCount/, 'suggestionMenuCount 必须导出给两处共用');
assert.match(suggestSrc, /export function pickSuggestionName/, 'pickSuggestionName 必须导出给两处共用');

// 逐个调用方断言：导入 + 真的用上 hook / 组件 / 两条规则。
const CALLERS = [
  {
    name: '顶部全局搜索栏',
    file: 'src/components/TopBar.js',
    usesOptionsHook: /useSearchSuggestions\(query/,
  },
  {
    name: '找歌页搜索框',
    // 缺陷就在这个文件：它连 useSearchSuggestions 都没 import。
    file: 'src/components/Download.js',
    usesOptionsHook: /useSearchSuggestions\(keyword/,
  },
];

for (const caller of CALLERS) {
  const src = read(caller.file);
  assert.match(
    src,
    /from '\.\/SearchSuggestions\.js'/,
    `${caller.name}必须从 SearchSuggestions.js 引入补全实现（不要各写一套）`,
  );
  assert.match(src, /useSearchSuggestions/, `${caller.name}没有调用补全取数 hook —— 这就是「只有一边有联想」`);
  assert.match(src, caller.usesOptionsHook, `${caller.name}的 hook 参数形态变了，请确认仍以输入框的值为准`);
  assert.match(src, /<SearchSuggestionList/, `${caller.name}必须渲染补全下拉组件`);
  assert.match(src, /resolveSuggestionKey\(/, `${caller.name}必须接同一套 ↑↓/Enter/Esc 规则`);
  assert.match(src, /suggestionMenuCount\(/, `${caller.name}必须用共用的项数换算`);
  assert.match(src, /pickSuggestionName\(/, `${caller.name}必须用共用的取词规则`);
  // 补全下拉开着时必须挂一层返回：安卓返回键/浏览器后退先收下拉，而不是退站。
  assert.match(src, /useBackLayer\(\{/, `${caller.name}的补全下拉必须挂返回栈，否则按返回直接退页/退站`);
  assert.match(
    src,
    /aria-activedescendant=/,
    `${caller.name}下拉必须有 aria-activedescendant，否则读屏与键盘用不了`,
  );
}

// 找歌页额外锁几条易漏的细节。
const downloadSrc2 = read('src/components/Download.js');
assert.match(
  downloadSrc2,
  /shouldShowSearchSuggest/,
  '找歌页必须避免在粘贴链接时弹补全（后端对 http 开头直接返回空，下拉只剩噪音）',
);
assert.doesNotMatch(
  downloadSrc2,
  /useSearchSuggestions\([^)]*enabled: true/,
  '补全的 enabled 必须受"下拉是否打开 + 是否链接"约束，不能恒为 true（否则关掉下拉还在后台请求）',
);

// ★ 改 bug 不许改变原有行为：`type=search` 的原生 Esc = 清空输入框。
//   若在 keydown 里无条件 preventDefault，Esc 会被吞掉、清空功能凭空消失。
assert.match(
  downloadSrc2,
  /if \(!decision\.handled\) return;\s*\n\s*e\.preventDefault\(\);/,
  '找歌页必须先判断 decision.handled 再 preventDefault —— 否则 Esc 的原生「清空输入框」被吞掉',
);
assert.doesNotMatch(
  downloadSrc2,
  /if \(decision\.handled\) e\.preventDefault\(\);\s*\n\s*if \(decision\.action === 'close'\)/,
  '找歌页不得照抄无条件 preventDefault 的写法（会让 Esc 清空输入框失效）',
);

// 返回值栈的那一层必须绑定"下拉真的可见"，而不是"输入框获得过焦点"。
// 否则空输入/粘贴链接时按返回会收掉一层看不见的东西，用户以为按键失灵。
assert.match(
  downloadSrc2,
  /useBackLayer\(\{\s*\n\s*active: suggestEnabled,/,
  '找歌页的返回层必须 active: suggestEnabled（真的可见），不能是 suggestOpen',
);

// ---------- ⑤ 两处搜索框必须是同一副长相 ----------
//
// ★ 用户 2026-12 报「现在的搜索框乱七八糟的」：顶栏与找歌页当时是两个完全不同的控件
//   （顶栏是灰底圆角无边框，找歌页走 ui/Input 的白底边框卡片 + text-sm），
//   而找歌页上这两个框同时存在（顶栏一个、页面一个），并排看就是两副长相。
//   外观现在收在 ui/searchField.js，两个调用方都必须用它，不允许再各自手写一串类。

const stripComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '');

const searchFieldSrc = read('src/ui/searchField.js');
assert.match(searchFieldSrc, /export const SEARCH_FIELD_INPUT_CLASS/, '搜索框外观必须只有一处定义');
assert.match(searchFieldSrc, /export const SEARCH_FIELD_ICON_CLASS/, '放大镜定位必须与输入框一起定义');
assert.match(searchFieldSrc, /rounded-control/, '搜索框圆角必须走 rounded-control 令牌');
assert.match(searchFieldSrc, /type-body/, '搜索框文字必须用 type-body（不得混 text-sm：两套 14px 行高）');
assert.match(searchFieldSrc, /pl-9/, '输入框必须为左侧放大镜留出内边距');

for (const caller of CALLERS) {
  const src = read(caller.file);
  assert.match(src, /from '\.\.\/ui\/searchField'/, `${caller.name}必须使用共用的搜索框外观`);
  assert.match(src, /SEARCH_FIELD_INPUT_CLASS/, `${caller.name}的输入框必须用共用外观类（不要再手写 bg-/rounded- 组合）`);
  assert.match(src, /SEARCH_FIELD_ICON_CLASS/, `${caller.name}的放大镜必须用共用定位类`);
  // 反向断言：不得再各自手写整套外观，否则"统一"会被悄悄改回去。
  assert.doesNotMatch(
    stripComments(src),
    /rounded-control bg-secondary py-2 pl-9/,
    `${caller.name} 不得再手写搜索框外观（应引用 ui/searchField）`,
  );
}

// 找歌页的搜索行不得再回到「输入框保底 12rem + 三个按钮挤一行」的老样子：
// 320~360px 宽度下放不下，按钮会换行，清缓存单独掉到第二行最左边。
const downloadStripped = stripComments(read('src/components/Download.js'));
assert.doesNotMatch(
  downloadStripped,
  /min-w-\[12rem\]/,
  '找歌页搜索框不得再用 min-w-[12rem]（窄屏会挤成两行）',
);
assert.match(
  downloadStripped,
  /className="relative min-w-0 flex-1"/,
  '找歌页搜索框必须用 min-w-0 flex-1（可随窄屏收缩，保证一行放得下）',
);

console.log('search suggestion & page filter tests passed');