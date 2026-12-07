import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 「查看并导入他人歌单」门禁(2026-12)。
//
// 用户要求:导入平台歌单弹窗里能填别人的用户 ID,导入 TA 的歌单。
// 这条链路横跨四层(弹窗 → /api/v1/user_playlists → Go provider → sidecar 适配器),
// 任何一层少接一根线,界面上都只是「TA 没有歌单」,看起来像对方没歌单而不是功能没接。
// 所以这里把四层的接线都锁住,另外锁死 QQ 用户歌单接口的真实字段名 ——
// 过去 QQCollections._playlist 只认搜索接口的 dissname/imgurl/song_count,
// 而用户歌单接口实际返回 diss_name/diss_cover/song_cnt/tid,导致 QQ 页签恒为空。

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

check('前端 API 封装会把 uid 带进查询串,并提供昵称搜索', () => {
  const musicdl = read('src/services/musicdl.js');
  assert.match(
    musicdl,
    /export const getUserPlaylists = async \(sources = \[\], options = \{\}\)/,
    'getUserPlaylists 必须接受 options.uid',
  );
  assert.match(musicdl, /if \(uid\) params\.append\('uid', uid\)/, 'uid 没有拼进请求参数');
  assert.match(musicdl, /export const searchPlatformUsers = async \(source, keyword\)/, '缺少按昵称搜用户的 API 封装');
  assert.match(musicdl, /\/api\/v1\/user_search\?/, '昵称搜索没有请求 /api/v1/user_search');
});

check('导入弹窗真的把 uid 发给后端,并提供返回入口', () => {
  const modal = read('src/components/ImportPlaylistModal.js');
  assert.match(modal, /await getUserPlaylists\(sources, \{ uid \}\)/, '弹窗没有把 uid 传给 API');
  assert.match(modal, /查看他人的/, '缺少「查看他人歌单」输入框');
  assert.match(modal, /返回我的歌单/, '查看他人后必须能一键回到自己的歌单');
  assert.match(modal, /该用户没有公开歌单/, '查看他人且结果为空时不能复用「平台下没有歌单」文案');
  assert.match(modal, /请确认用户 ID 正确,且对方公开了歌单/, '他人歌单报错时缺少可执行提示');
});

check('昵称输入走「搜用户 → 选候选 → 拉歌单」,而不是直接当 uid', () => {
  const modal = read('src/components/ImportPlaylistModal.js');
  assert.match(modal, /searchPlatformUsers\(active, raw\)/, '昵称没有被送去搜索用户');
  assert.match(modal, /const looksLikeUserLink/, '缺少链接/昵称判别');
  assert.match(modal, /找到 \{userCandidates\.length\} 个用户/, '候选用户列表没有渲染');
  assert.match(modal, /viewCandidate\(candidate\)/, '候选用户不可点击');
  assert.match(modal, /没有找到这个昵称的用户/, '昵称无结果时缺少可执行提示');
});

check('查看他人失败不得清空弹窗(真实事故:输入昵称后弹窗变空白)', () => {
  const modal = read('src/components/ImportPlaylistModal.js');
  assert.match(
    modal,
    /if \(!uid\) \{\s*setTabs\(\[\]\)/,
    '只有「我的歌单」加载失败才能清空 tabs;查看他人失败必须保留输入框和列表',
  );
});

check('后端提供按昵称搜用户的路由与 provider', () => {
  const jsonApi = read('../backend/internal/web/json_api.go');
  assert.match(jsonApi, /userSecure\.GET\("\/user_search", jsonUserSearchHandler\)/, '路由没有注册 /user_search');
  const handlers = read('../backend/internal/web/json_api_handlers.go');
  assert.match(handlers, /func jsonUserSearchHandler/, '缺少 user_search handler');
  assert.match(handlers, /userSearchFuncProvider\(source\)/, '搜索 handler 没有接 provider');
  const providers = read('../backend/core/providers.go');
  assert.match(providers, /userSearchSourceNames = \[\]string\{"netease"\}/, 'QQ 没有公开用户搜索,不应进搜索源清单');
  assert.match(providers, /Action: "search_user"/, 'core 没有向 sidecar 发 search_user');
});

check('后端 user_playlists 路由支持 uid 并走独立的 profile provider', () => {
  const handlers = read('../backend/internal/web/json_api_handlers.go');
  assert.match(handlers, /normalizeUserPlaylistUID\(c\.Query\("uid"\)\)/, '路由没有解析 uid');
  assert.match(handlers, /userProfilePlaylistsFuncProvider\(src\)/, 'uid 路径没有接「他人歌单」provider');
  assert.match(handlers, /return fn\(uid, 1, 50\)/, 'uid 没有传给 profile provider');

  const providers = read('../backend/core/providers.go');
  assert.match(providers, /type UserProfilePlaylistsFunc/, 'core 缺少按用户查歌单的函数类型');
  assert.match(providers, /Action: "user_playlists", UserID: strings\.TrimSpace\(userID\)/, 'sidecar 请求没带 UserID');

  const uid = read('../backend/internal/web/user_playlist_uid.go');
  assert.match(uid, /parsed\.Fragment/, '网易 hash 主页(id 在 fragment 里)会解析不到');
  assert.match(uid, /"uin", "uid"/, 'QQ 主页链接的 uin 参数没有解析');
  assert.match(uid, /\/playlist/, '歌单链接必须被拒绝,否则会拿歌单 id 去查用户');
});

check('sidecar 把 user_id 透传给平台适配器,且两平台都按它查询', () => {
  const collections = read('../backend/provider_bridge/collections.py');
  assert.match(collections, /user_id=str\(payload\.get\("user_id"\) or ""\)/, 'sidecar 没有透传 user_id');
  assert.match(collections, /action == "search_user"/, 'sidecar 没有 search_user 分支');

  const netease = read('../backend/provider_bridge/platforms/netease.py');
  assert.match(netease, /uid = string\(user_id\)/, '网易没有优先使用指定 uid');
  assert.match(netease, /if not uid:\s*\n\s*account =/, '网易在指定 uid 时仍会去查当前登录账号');
  assert.match(netease, /def search_user/, '网易缺少按昵称搜用户');
  assert.match(netease, /self\._search\(keyword, 1002\)/, '网易用户搜索必须用 type=1002');

  const qq = read('../backend/provider_bridge/platforms/qq.py');
  assert.match(qq, /uin = string\(user_id\) or self\._cookie_uin\(\)/, 'QQ 没有优先使用指定 uin');
  assert.match(qq, /check privacy|未公开歌单/, 'QQ 未公开歌单必须给出可读错误,不能静默返回空列表');
  assert.match(qq, /不支持按昵称搜索/, 'QQ 没有公开用户搜索,必须明确拒绝昵称输入');
});

check('QQ 用户歌单按真实字段名解析(diss_name/diss_cover/song_cnt/tid)', () => {
  const qq = read('../backend/provider_bridge/platforms/qq.py');
  assert.match(qq, /first\(raw, "dissname", "diss_name", "name"\)/, '歌单名没有读用户接口的 diss_name');
  assert.match(qq, /first\(raw, "imgurl", "logo", "diss_cover"\)/, '封面没有读用户接口的 diss_cover');
  assert.match(qq, /first_integer\(raw, "song_count", "songnum", "song_cnt"\)/, '曲目数没有读用户接口的 song_cnt');
  assert.match(qq, /integer\(raw\.get\("tid"\)\)/, '歌单 id 没有读用户接口的 tid');
});
