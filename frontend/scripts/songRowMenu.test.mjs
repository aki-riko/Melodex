// 歌曲行「更多」菜单结构契约测试(2026-12)。
//
// 用户报「这个菜单现在乱七八糟的」。截图里的菜单(「我喜欢」页的一行)是:
//   播放 / 验音质/可播
//   ──
//   存到服务器 / 缓存到本机 / 取消收藏 / 加入歌单 / 查看歌词
//   ──
//   取消喜欢
//
// 两处真实问题:
//   ① **同一个动作出现两次** ——「取消收藏」走收藏接口、「取消喜欢」走歌单移除接口,
//      结果都是「把这首歌从我喜欢里拿掉」,却分在两处、中间还夹着别的项。
//   ② **同组不同类** —— 保存类(存到服务器/缓存到本机)与内容类(加入歌单/查看歌词)
//      交错,收藏夹在中间;「验音质」这种低频诊断反而占了第二行的位置。
//
// 现在的分组(自上而下),本测试逐条锁死:
//   ① 用它:      播放 / 加入歌单
//   ② 留下它:    收藏(或「我喜欢」页不重复) / 存到服务器 / 缓存到本机
//   ③ 检查它:    验音质/可播(低频诊断;**已存到服务器时整组隐藏** —— 播放走 NAS 副本,验活没意义)
//   ④ 移除:      危险操作,永远最后
//
// 2026-12 追加:用户判定「查看歌词」(只显示 LRC 原文的弹窗)是鸡肋,连同
// useSongLyric 弹窗一起移除;播放页/播放条的滚动歌词是另一套实现,不受影响。
// 下面用反向断言防止这个入口被"顺手"加回来。
//
// 运行: node scripts/songRowMenu.test.mjs   (或 npm run test:row-menu)

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const failures = [];
const check = (fn, label) => {
  try {
    fn();
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
  }
};

// 断言锚点一律用 hint 或稳定标签,而不是行号 —— 行号每改一次文件就漂。
// ⚠ 先剥注释再断言:文件头与菜单注释里写着「取消收藏」「取消喜欢」这些词,
//    不剥的话"不得重复"之类断言会被作者自己的说明文字误伤(本项目已踩过三次)。
const stripComments = (code) => code
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

const readSrc = async (rel) => readFile(new URL(`../src/${rel}`, import.meta.url), 'utf8');

const songRow = stripComments(await readSrc('components/SongRow.js'));
const myPlaylist = stripComments(await readSrc('components/MyPlaylist.js'));

// 只取「更多」菜单本体里的内容,避免把行内按钮、卡片动作也算进顺序。
const menuStart = songRow.indexOf('<MenuPopover');
const menuEnd = songRow.indexOf('</MenuPopover>');
const menu = menuStart >= 0 && menuEnd > menuStart ? songRow.slice(menuStart, menuEnd) : '';

const HINT = {
  play: '立即播放这首歌',
  addToPlaylist: '组织到自建歌单',
  favorite: '同时会静默存到服务器',
  download: '长期保存进 NAS 曲库，任何设备可听',
  cache: '存进当前浏览器，可离线听',
  inspect: '只检查当前这一首',
  remove: 'label={removeTitle}',
};

const at = (marker) => menu.indexOf(marker);

check(() => {
  assert.ok(menu, 'SongRow 里找不到 <MenuPopover>…</MenuPopover>,菜单结构变了?请同步更新本门禁');
  for (const [key, marker] of Object.entries(HINT)) {
    assert.ok(at(marker) >= 0, `菜单里找不到「${key}」这一项(锚点:${marker})`);
  }
}, '菜单项齐全');

check(() => {
  // 组内顺序:先「用它」,再「留下它」,再「检查它」,最后「移除」。
  const order = [
    ['播放', HINT.play],
    ['加入歌单', HINT.addToPlaylist],
    ['收藏', HINT.favorite],
    ['存到服务器', HINT.download],
    ['缓存到本机', HINT.cache],
    ['验音质/可播', HINT.inspect],
    ['移除', HINT.remove],
  ];
  for (let i = 1; i < order.length; i += 1) {
    const [prevName, prevMarker] = order[i - 1];
    const [name, marker] = order[i];
    assert.ok(
      at(prevMarker) < at(marker),
      `菜单顺序不对:「${prevName}」必须排在「${name}」之前(当前是反的/交错的)`,
    );
  }
}, '四组顺序');

check(() => {
  // 「我喜欢」页的移除项就是取消收藏 —— 菜单里的收藏项必须被 removeIsFavorite 守门,
  // 否则同一个动作又会出现两次。
  assert.match(
    songRow,
    /removeIsFavorite/,
    'SongRow 必须接收 removeIsFavorite(否则无法在「我喜欢」页去重)',
  );
  const favoriteAt = at(HINT.favorite);
  const guardAt = menu.lastIndexOf('!removeIsFavorite', favoriteAt);
  assert.ok(guardAt >= 0, '菜单里的收藏项必须由 {!removeIsFavorite && …} 守门;现在是无条件渲染');
}, '收藏项去重守门');

check(() => {
  assert.match(
    myPlaylist,
    /removeIsFavorite=\{removable && collectionKind === 'favorite'\}/,
    'MyPlaylist 必须只在「我喜欢」歌单且该行有移除项时传 removeIsFavorite',
  );
  // 反向断言:不许改成"移除项只对非收藏歌单开放"来回避重复 —— 那会让
  // 手机端在「我喜欢」页彻底没有移除入口(行内心形按钮在手机上不渲染)。
  assert.match(
    myPlaylist,
    /onRemove=\{removable \? handleRemove : undefined\}/,
    '「我喜欢」页的移除项必须保留(手机端唯一的取消喜欢入口),重复项应去掉菜单里那一条',
  );
}, 'MyPlaylist 接线');

check(() => {
  // 「已存到服务器」时不该再出现验活 —— 播放走 NAS 副本,在线源可不可播与用户无关。
  assert.match(
    songRow,
    /const hasServerSave = downloadedToServer \|\| dlState === 'done'/,
    '「已存到服务器」判据必须是 downloadedToServer(上下文)或 dlState=done(本次刚存完)',
  );
  const inspectAt = at(HINT.inspect);
  const guardAt = menu.lastIndexOf('!hasServerSave', inspectAt);
  assert.ok(guardAt >= 0, '验音质/可播必须由 {!hasServerSave && …} 守门;现在已存到服务器也照样出现');
}, '已存服务器不显示验活');

check(() => {
  // 反向断言:「查看歌词」入口与只读 LRC 弹窗已整体移除,别被顺手加回来。
  assert.doesNotMatch(songRow, /onShowLyric/, 'SongRow 不得再有 onShowLyric(歌词弹窗已移除)');
  assert.ok(!menu.includes('打开 LRC 文本'), '菜单里不得再出现「查看歌词」');
  assert.doesNotMatch(myPlaylist, /onShowLyric/, 'MyPlaylist 不得再接歌词弹窗');
}, '歌词入口不得复活');

check(() => {
  // 危险区必须在最后,且结束菜单 —— 不许在后面再挂普通项。
  const removeAt = at(HINT.remove);
  const tail = menu.slice(removeAt);
  assert.ok(
    !Object.values(HINT).some((marker) => marker !== HINT.remove && tail.includes(marker)),
    '「移除」之后不得再出现其它菜单项(危险操作必须留在最后)',
  );
}, '危险操作收尾');

if (failures.length) {
  console.error('歌曲行菜单结构门禁失败:');
  failures.forEach((message) => console.error(`  - ${message}`));
  process.exit(1);
}

console.log('歌曲行菜单结构门禁通过:分组顺序 / 收藏去重 / 已存服务器不显示验活 / 歌词入口已移除 / 危险操作收尾。');
