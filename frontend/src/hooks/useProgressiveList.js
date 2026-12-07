import { useCallback, useEffect, useRef, useState } from 'react';

// 长列表渐进渲染:首屏只挂载前 N 行,滚到接近底部再追加。
//
// 为什么需要(2026-12 真机 CDP 实测):
//   「最近播放」后端封顶 500 条,前端把这 500 首**全部**挂载 —— 15478 个 DOM 节点,
//   其中约 488 行在屏幕外(视口 794px / 行高 65px,一屏只看得到 12 行)。
//   切进该页时主线程上出现 8~9 个长任务、合计 1.4~1.7 秒,最大帧 366~383ms ——
//   用户感知就是「切页面卡一下」。
//
//   只加 CSS `content-visibility` 能让屏幕外的行跳过布局/绘制(实测长任务砍掉约 64%),
//   但 React 仍然要创建并挂载这 500 个组件、建出这 1.5 万个节点 —— 剩下的约 310ms
//   长任务就来自这里。真正的修法是**少挂载**:只渲染用户看得到的部分。
//
// 语义:
//   · 默认先渲染 60 行(约 5 屏,正常滚动不会立刻见底),之后每次追加 100 行;
//   · 追加由 IntersectionObserver 驱动(哨兵放到列表末尾),不需要"加载更多"按钮,
//     用户就是普通地往下滚;
//   · **不做重置** —— limit 只增不减。搜索过滤时列表变短直接显示全部;
//     清掉过滤时沿用已增长的 limit,仍然正确(只是可能多渲染几行)。
//     刻意不监听 list 的引用:调用方普遍传 `filter.filtered`,那个数组每次渲染都可能是新引用,
//     依赖它会导致「每渲染一次就把 limit 重置回首屏」的死循环式抖动。
//   · 没有 IntersectionObserver(老浏览器 / 测试环境)直接全量,退化成旧行为。
//
// 用法:
//   const { visible, hasMore, sentinelRef } = useProgressiveList(list);
//   {visible.map(...)}
//   {hasMore && <div ref={sentinelRef} className="h-px" aria-hidden="true" />}
export const PROGRESSIVE_LIST_INITIAL = 60;
export const PROGRESSIVE_LIST_STEP = 100;
// 提前约一屏半开始追加,滚动时不会看到"到底了"再突然长出内容。
const DEFAULT_ROOT_MARGIN = '1200px';

export function useProgressiveList(list, {
  initial = PROGRESSIVE_LIST_INITIAL,
  step = PROGRESSIVE_LIST_STEP,
  rootMargin = DEFAULT_ROOT_MARGIN,
} = {}) {
  const [limit, setLimit] = useState(initial);
  const [node, setNode] = useState(null);

  // 总数放 ref:observer 回调里要用最新值,但不该因为它变化就重建观察器。
  const totalRef = useRef(list.length);
  totalRef.current = list.length;

  const hasMore = list.length > limit;
  const visible = hasMore ? list.slice(0, limit) : list;

  // callback ref 用 setState 落地(与 useInViewport 同一模式,React 18 没有 ref cleanup):
  // 同一个元素不重复 set,避免每次父级渲染都重建观察器。
  const sentinelRef = useCallback((element) => {
    setNode((prev) => (prev === (element || null) ? prev : (element || null)));
  }, []);

  useEffect(() => {
    if (!node || !hasMore) return undefined;
    if (typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function') {
      // 没有观察能力:直接全量,宁可慢也不能让列表停在首屏。
      setLimit((n) => Math.max(n, totalRef.current));
      return undefined;
    }

    // 主滚动区是 #app-main(overflow-y-auto)。以它作 root,rootMargin 才能
    // 真正按滚动容器提前一屏半;拿不到就退回 viewport 语义。
    const scroller = document.getElementById('app-main');
    const root = scroller && scroller.contains(node) ? scroller : null;

    let observer;
    try {
      observer = new window.IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setLimit((n) => Math.min(n + step, totalRef.current));
        }
      }, { root, rootMargin });
      observer.observe(node);
    } catch {
      setLimit((n) => Math.max(n, totalRef.current));
      return undefined;
    }

    return () => observer.disconnect();
    // limit 必须在依赖里:追加后哨兵下移,要重新观察才能判断是否仍在预取范围内。
  }, [node, hasMore, limit, step, rootMargin]);

  return { visible, hasMore, sentinelRef, limit, total: list.length };
}

export default useProgressiveList;
