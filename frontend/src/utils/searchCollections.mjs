// 搜索结果里歌单/专辑的去重合并。
//
// 同一张歌单可能从两路回来:
//   · 关键词搜索(type=playlist);
//   · 粘贴歌单链接时 type=song 的链接解析(部分源会顺带带回歌单对象)。
// 按 source+id 去重并保留**第一次出现**的那份:先到的通常是关键词搜索的完整元数据,
// 且列表顺序本来就是"先从主力源来"的,重排会让卡片位置闪动。
//
// 没有 source 或 id 的条目直接丢弃 —— 没有 id 就打不开详情,留着只会是点不动的死卡片。
export const collectionKey = (item) => {
  const source = String(item?.source || '').trim();
  const id = String(item?.id || '').trim();
  return source && id ? `${source}\u0000${id}` : '';
};

export const mergeCollections = (...lists) => {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const key = collectionKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
};
