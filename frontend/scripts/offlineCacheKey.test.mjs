// 离线缓存「本机」身份契约测试。
//
// 用户报的原话:「那个下载到本机那个, 不能智能识别已经存在的吗, 会重复下载啊」。
// 根因: key 里混进了 extra 的哈希, 而 extra 含 _rank / play_auth / lyric 这类
// 每次请求都可能不同的字段 —— 同一首歌换个入口(找歌 ↔ 歌单)就换一个 key,
// 于是已缓存的歌认不出来, 再点「缓存到本机」会重新下载一份。
//
// 这里锁四件事:
//   1. 同一首歌(同 source+id)不管 extra 怎么变, key 必须相同;
//   2. 不同 source / id / 用户必须得到不同 key(不能过度合并);
//   3. 旧记录(v1 带 extra 哈希的 key)能被折叠成同一 key —— 迁移用 stableOfflineRecordKey;
//   4. 源码门禁: DB_VERSION >= 2、迁移函数在位、offlineSongKey 不得再引用 songExtraHash。
//
// 运行: node scripts/offlineCacheKey.test.mjs   (或 npm run test:offline)

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  offlineUserKey,
  stableOfflineRecordKey,
  stableOfflineSongKey,
} from '../src/utils/offlineIdentity.js';

const here = dirname(fileURLToPath(import.meta.url));
const script = await readFile(resolve(here, '../src/services/offlineAudio.js'), 'utf8');

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};

const neteaseSong = (extra, overrides = {}) => ({
  id: '186016',
  source: 'netease',
  name: '晴天',
  artist: '周杰伦',
  album: '叶惠美',
  duration: 269,
  extra,
  ...overrides,
});

// 同一首网易云歌在「找歌搜索」里的 extra(实测形状: _rank 是本次结果名次,
// play_auth 是带签名的临时凭证, lyric 有的路径带有的不带)
const searchExtra = {
  _rank: '3',
  provider: 'charles-musicdl',
  provider_commit: 'b4cecd9d',
  play_auth: 'signed-token-A',
  lyric: '[00:00.00]故事的小黄花',
};
// 同一首歌从歌单/专辑进来时的 extra(platforms/netease.py 的 track_payload)
const playlistExtra = { song_id: '186016', album_id: '34720827' };

check('extra 完全不同(搜索 vs 歌单)也必须是同一个离线 key', () => {
  assert.equal(
    stableOfflineSongKey(neteaseSong(searchExtra), 7),
    stableOfflineSongKey(neteaseSong(playlistExtra), 7),
  );
});

check('extra 里的 _rank / play_auth 变化不影响 key', () => {
  const later = { ...searchExtra, _rank: '11', play_auth: 'signed-token-B' };
  assert.equal(
    stableOfflineSongKey(neteaseSong(searchExtra), 7),
    stableOfflineSongKey(neteaseSong(later), 7),
  );
});

check('extra 缺失 / 为 JSON 字符串 / 为 null 时 key 一致', () => {
  const base = stableOfflineSongKey(neteaseSong(playlistExtra), 7);
  assert.equal(stableOfflineSongKey(neteaseSong(null), 7), base);
  assert.equal(stableOfflineSongKey(neteaseSong(undefined), 7), base);
  assert.equal(stableOfflineSongKey(neteaseSong(JSON.stringify(searchExtra)), 7), base);
});

check('不同源 / 不同 id / 不同用户必须得到不同 key', () => {
  const base = stableOfflineSongKey(neteaseSong(playlistExtra), 7);
  assert.notEqual(stableOfflineSongKey(neteaseSong(playlistExtra, { source: 'qq' }), 7), base);
  assert.notEqual(stableOfflineSongKey(neteaseSong(playlistExtra, { id: '186017' }), 7), base);
  assert.notEqual(stableOfflineSongKey(neteaseSong(playlistExtra), 8), base);
});

check('兼容大写字段名(ID / Source), 与 normalizeSongIdentity 口径一致', () => {
  assert.equal(
    stableOfflineSongKey({ ID: '186016', Source: 'netease', Extra: playlistExtra }, 7),
    stableOfflineSongKey(neteaseSong(playlistExtra), 7),
  );
});

check('userId 归一化: 数字 7 与字符串 "7" 是同一个用户, 0/未登录等价', () => {
  assert.equal(offlineUserKey(7), offlineUserKey('7'));
  assert.equal(offlineUserKey(undefined), '0');
  assert.equal(offlineUserKey(null), '0');
  assert.equal(offlineUserKey(''), '0');
});

check('旧记录 key 折叠: 带 extra 哈希的 v1 记录算出稳定 key', () => {
  const legacyRow = {
    key: '7:netease:186016:0badc0de',
    userId: '7',
    source: 'netease',
    id: '186016',
    cachedAt: '2026-07-04T23:06:09.000Z',
  };
  assert.equal(stableOfflineRecordKey(legacyRow), '7:netease:186016');
  assert.equal(stableOfflineRecordKey(legacyRow), stableOfflineSongKey(neteaseSong(searchExtra), 7));
});

check('脏记录(缺 source 或 id)不产出 key, 迁移时必须原样保留', () => {
  assert.equal(stableOfflineRecordKey({ userId: 7, id: '186016' }), '');
  assert.equal(stableOfflineRecordKey({ userId: 7, source: 'netease' }), '');
  assert.equal(stableOfflineRecordKey(null), '');
});

check('源码门禁: 数据库版本已升到 2, 且升级时会调用迁移', () => {
  assert.match(script, /const DB_VERSION = 2;/, 'DB_VERSION 必须是 2, 否则旧记录不会被折叠');
  assert.match(script, /migrateLegacyKeys\(req\.transaction\.objectStore\(TRACK_STORE\)\)/,
    'onupgradeneeded 必须调用 migrateLegacyKeys');
  assert.match(script, /\(event\.oldVersion \|\| 0\) < 2/, '迁移必须只对 v1 库执行');
});

check('源码门禁: offlineSongKey 不得再引用 extra 哈希(防止回退)', () => {
  const line = script.split('\n').find((text) => text.includes('export const offlineSongKey'));
  assert.ok(line, '找不到 offlineSongKey 定义');
  assert.doesNotMatch(line, /songExtraHash|songIdentityKey|offlineExtraHash/,
    'offlineSongKey 又带上了 extra 哈希 —— 会退回到"同一首歌换页面就不认"的 bug');
});

console.log(`\n通过 ${passed} 项`);
