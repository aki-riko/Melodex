// 搜索结果分类(单曲 / 专辑 / 歌单)的纯逻辑。
//
// 2026-12:此前三类结果**平铺**在同一页 —— 歌单 82 张、专辑 8 张先占掉两屏,
// 用户搜的歌被推到最下面。现在顶部用分段控件切换,一次只显示一类。
//
// 抽成纯函数是为了让 node 门禁能直接跑(scripts/searchResultTabs.test.mjs):
// 「空分类不显示」「当前分类在新结果里消失时回退」这类规则写在 JSX 里
// 只能靠肉眼 review,写成函数才能做运行期断言。

export const RESULT_TAB_ORDER = ['songs', 'albums', 'playlists'];

/** 只保留数量 > 0 的分类,顺序固定为 单曲 → 专辑 → 歌单。 */
export function availableResultTabs(counts = {}, order = RESULT_TAB_ORDER) {
  return order.filter((value) => Number(counts?.[value] || 0) > 0);
}

/** 当前选中的分类仍可用就保留;否则回退到第一个有结果的分类(全空时回「单曲」)。 */
export function resolveResultTab(selected, available) {
  const values = Array.isArray(available) ? available : [];
  if (values.includes(selected)) return selected;
  return values[0] || 'songs';
}
