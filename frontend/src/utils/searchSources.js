// 搜索来源筛选的持久化与归一化。
//
// 找歌页的「来源」 Combobox 选择哪些平台参与搜索:
//   · 空数组 = **默认来源**(不向后端传 sources,后端按 GetDefaultSourceNames 扇出)
//     —— 这样默认行为与加这个控件之前逐字节一致;
//   · 非空 = 只搜这些源(请求带上重复的 sources 参数)。
//
// 选择按设备持久化(localStorage,与音量/播放模式一致),刷新/切页不丢。
// 存储键必须带 `melodex_` 前缀并集中在这里,避免散落的字面量拼错。
export const SEARCH_SOURCES_STORAGE_KEY = 'melodex_search_sources';

/**
 * 归一化源列表:只收字符串、去空白、转小写、去重、保持顺序。
 * 非数组输入(脏存储/旧版本格式)一律当空,即回到默认来源。
 */
export const normalizeSearchSources = (value) => {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const key = String(item ?? '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
};

/**
 * 源列表的稳定键(参与 react-query 的 queryKey)。
 * 排序后再拼:勾选顺序不同但集合相同必须命中同一次查询/同一份缓存。
 */
export const searchSourcesKey = (sources) => normalizeSearchSources(sources).sort().join(',');

/**
 * 读取设备上的来源筛选。存储不可用(隐私模式/配额)时按默认来源处理,绝不抛错。
 * storage 可注入,便于纯 Node 环境测试。
 */
export const readSearchSources = (storage = globalThis.localStorage) => {
  try {
    const raw = storage?.getItem(SEARCH_SOURCES_STORAGE_KEY);
    if (!raw) return [];
    return normalizeSearchSources(JSON.parse(raw));
  } catch (err) {
    console.warn('[searchSources] 读取来源筛选失败，按默认来源处理', err);
    return [];
  }
};

/**
 * 保存来源筛选。空数组清除存储键(语义 = 默认来源)。
 */
export const writeSearchSources = (sources, storage = globalThis.localStorage) => {
  try {
    const list = normalizeSearchSources(sources);
    if (!list.length) storage?.removeItem(SEARCH_SOURCES_STORAGE_KEY);
    else storage?.setItem(SEARCH_SOURCES_STORAGE_KEY, JSON.stringify(list));
  } catch (err) {
    // 配额/隐私模式不影响本次会话内的筛选,只是下次打开不记得。
    console.warn('[searchSources] 保存来源筛选失败', err);
  }
};

/**
 * 勾选/取消一个源。返回新数组(不修改入参)。
 * 取消最后一个源时回到默认来源(空数组),与「默认来源」选项语义一致。
 */
export const toggleSearchSource = (sources, source) => {
  const list = normalizeSearchSources(sources);
  const key = String(source ?? '').trim().toLowerCase();
  if (!key) return list;
  return list.includes(key) ? list.filter((item) => item !== key) : [...list, key];
};
