// 离线缓存(「本机」)的歌曲身份。
//
// ★ 为什么不在 offlineAudio.js 里就地写、也不复用 songIdentityKey:
//   songIdentityKey 带 **extra 的哈希**, 那是播放队列/React key 需要的"这一条结果"
//   的身份; 而离线缓存的语义是"这首歌的音频文件", 与它来自搜索还是来自歌单无关。
//
//   实测同一首网易云歌曲(186016)在两个入口拿到的 extra 完全不同:
//     · 找歌搜索  { _rank: "3", provider: "charles-musicdl", play_auth, lyric, ... }
//                 —— _rank 是它在本次结果里的名次, play_auth 是带签名的临时凭证,
//                 lyric 有的路径带、有的不带, 每次都可能不同;
//     · 歌单/专辑 { song_id: "186016", album_id: "34720827" }
//   把 extra 算进 key 的后果(用户报的正是这个):
//     「本机」徽章认不出来 → 再点「缓存到本机」重新下载一份 → IndexedDB 里同一首歌
//     出现多份 → 离线播放也命中不了本机文件。
//
//   所以这里只用 source + id。音质、歌词、副歌点位都是**同一首歌的元数据**,
//   不是身份; 它们变化时应该更新那条记录, 而不是另开一条。

const textValue = (value) => (value == null ? '' : String(value));

export const offlineUserKey = (userId) => String(userId || 0);

/** 歌曲对象 → 稳定的离线缓存 key(`用户:源:id`)。 */
export const stableOfflineSongKey = (song, userId) => {
  const id = textValue(song?.id ?? song?.ID);
  const source = textValue(song?.source ?? song?.Source);
  return `${offlineUserKey(userId)}:${source}:${id}`;
};

/**
 * IndexedDB 记录 → 稳定的离线缓存 key。迁移旧记录时用:
 * v1 的 key 是 `用户:源:id:extra哈希`, 这里会把它折叠成 `用户:源:id`。
 * 缺 source/id 的脏记录返回空串, 调用方应保持原样(不动它)。
 */
export const stableOfflineRecordKey = (record) => {
  const id = textValue(record?.id);
  const source = textValue(record?.source);
  if (!source || !id) return '';
  return `${offlineUserKey(record?.userId)}:${source}:${id}`;
};
