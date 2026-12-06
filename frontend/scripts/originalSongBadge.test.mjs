// 「原唱」徽章的契约测试。
//
// 背景(2026-12): 用户要求搜索结果标出原唱。
//   数据来自三个平台的一手标注字段(全部经 sidecar 实测确认):
//     · 网易 originCoverType=1
//     · 酷狗 isoriginal=1
//     · 酷我 originalsongtype=1
//   QQ/咪咕/汽水没有该字段 → 后端按「歌名+歌手」严格反查网易补上。
//   统一写进 extra.is_original="1"。
//
// 这条门禁锁四件事：
//   ① 判定必须是**严格等于 "1"**，不能被 "0"/"true"/任意非空串蒙混；
//   ② 徽章在手机上也要可见（不能 hidden lg:*）—— 与来源/VIP 同属决策信息；
//   ③ 只标「原唱」，源码里不得出现「翻唱」徽章（会错标原唱本人的 Live 版）；
//   ④ 徽章文案与 title 说的是"平台标注"，不能暗示是我们自己推断的。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(here, '..');
const read = (rel) => readFileSync(join(frontendRoot, rel), 'utf8');

const songRow = read('src/components/SongRow.js');

// ---------- ① 判定必须严格 ----------

assert.match(
  songRow,
  /const isOriginalSong = \(song\) =>[\s\S]*?=== '1'/,
  'isOriginalSong 必须严格比较 "1"：各源的非原唱值(酷狗 isoriginal=0、酷我 0)'
  + '混着原唱本人的 Live/伴奏版，任何"非空即真"的写法都会把 Live 版标成原唱',
);

// 判定函数存在且被真正调用（防止只有定义没有使用）
assert.match(
  songRow,
  /const originalSong = isOriginalSong\(rowSong\)/,
  '必须对 normalizeSong 后的行数据求值（extra 在归一化里透传）',
);

// ---------- ② 手机上必须可见 ----------

const badgeBlock = songRow.match(/\{originalSong && \([\s\S]*?\)\}/);
assert.ok(badgeBlock, '必须渲染 originalSong 徽章');

assert.doesNotMatch(
  badgeBlock[0],
  /hidden\s+lg:/,
  '「原唱」徽章不能在手机上隐藏：同名的伴奏/翻唱/DJ 版紧挨着排，'
  + '不标就只能点进去听才发现不是原版',
);

// ---------- ③ 只标原唱，绝不标翻唱 ----------

assert.match(badgeBlock[0], /原唱/, '徽章文案必须是「原唱」');

// 全文件不得新增"翻唱"徽章：各源的非原唱值混着原唱本人的 Live/伴奏版，
// 标成翻唱就是错标(实测 晴天 (Live) / 周杰伦 isoriginal=0)。
assert.doesNotMatch(
  songRow,
  />\s*翻唱\s*</,
  '不得渲染「翻唱」徽章 —— 平台的非原唱标记包含原唱本人的 Live/伴奏版本',
);

// ---------- ④ 文案说明来源 ----------

assert.match(
  badgeBlock[0],
  /title=/,
  '徽章必须有 title，说明这个判断的依据（平台标注，非本地猜测）',
);
assert.match(
  badgeBlock[0],
  /平台标注/,
  'title 必须写清是平台标注，避免被理解成本地推断',
);

// ---------- 位置：应在音质徽章之前 ----------

const originalIdx = songRow.indexOf('{originalSong && (');
const qualityIdx = songRow.indexOf('{q && <Badge');
assert.ok(originalIdx > 0 && qualityIdx > 0, '两个徽章都要存在');
assert.ok(
  originalIdx < qualityIdx,
  '「原唱」应排在音质之前："是不是我要的那首歌"比"多大码率"更靠前影响选择',
);

console.log('originalSongBadge.test.mjs: 全部通过');
