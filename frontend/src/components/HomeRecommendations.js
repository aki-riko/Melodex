import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useInfiniteQuery } from 'react-query';
import { Compass, Music, Play, RefreshCw } from 'lucide-react';
import { getRecommend, getPlaylistCategories, getCategoryPlaylists, coverProxyUrl } from '../services/musicdl';
import { onOpenPlaylist } from '../services/playlistBus';
import { useCachedRefresh } from '../hooks/useCachedRefresh';
import LoadingState from './LoadingState';
import PlaylistSongs from './PlaylistSongs';
import Button from '../ui/Button';
import EmptyState from '../ui/EmptyState';
import StatusLine from '../ui/StatusLine';
import ScrollRow from '../ui/ScrollRow';
import Segmented from '../ui/Segmented';
import { SectionHeader } from '../ui/Card';
import { cn } from '../ui/cn';
import { MEDIA_CARD_ROW_WIDTH, MEDIA_CARD_GRID_WIDTH, mediaCardClass } from '../ui/mediaCard';
import { sourceLabel } from '../utils/sourceLabels';

// 推荐源:后端 recommendProviderNames 实际支持 5 个
// (netease / qq / kugou / kuwo / migu)。
// 此前这里只写了 ['netease','qq'] —— 明明后端还能给 90 张,前端却只要了 60 张,
// 这是"推荐太少"最直接的原因之一。实测各源推荐条数(生产环境):
//   netease 30 / qq 30 / kugou 30 / kuwo 30 / migu 20
const RECOMMENDATION_SOURCES = ['netease', 'qq', 'kugou', 'kuwo', 'migu'];

// 分类浏览可用的源。category 能力来自同一套 provider 客户端,
// 但 qq / kuwo 的分类 ID 需要平台真实 ID(用分类名调用会 400/返回 0 张),
// 因此这里只自动选「按名称能稳定取到」的源;其余源在 UI 上不出现,避免点了空白。
// 实测:netease 12 个分类 × 30 张, migu 19 个分类 × 20 张,稳定可用。
const CATEGORY_SOURCES = ['netease', 'migu'];

// 「全部」这类无意义的分类(点进去等于回到推荐,占了位置没增加内容)
const IGNORED_CATEGORY_NAMES = new Set(['全部', '全部歌单', '推荐']);

// 卡片宽度按场景二选一：轮播里有固定宽度，网格里交给栅格（w-full）。
// ⚠ 不能两套类同时出现 —— cn() 不做 Tailwind 冲突合并，见 ui/mediaCard.js。
function PlaylistCard({ playlist, onOpen, showSource = false, inGrid = false }) {
  const [failed, setFailed] = useState(false);
  const cover = failed ? '' : coverProxyUrl(playlist);
  return (
    <button
      type="button"
      onClick={() => onOpen(playlist)}
      className={mediaCardClass(inGrid ? MEDIA_CARD_GRID_WIDTH : MEDIA_CARD_ROW_WIDTH)}
      title={`打开歌单「${playlist.name}」`}
    >
      <div className="relative aspect-square overflow-hidden rounded-md bg-secondary">
        {cover ? (
          <img
            src={cover}
            alt=""
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-slow ease-standard group-hover:scale-[1.03]"
            onError={() => setFailed(true)}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-muted-foreground">
            <Music size={28} aria-hidden="true" />
          </div>
        )}
        <span
          className="absolute bottom-2 right-2 flex h-10 w-10 items-center justify-center rounded-full bg-primary text-primary-foreground opacity-0 shadow-lg transition-opacity duration-base group-hover:opacity-100 group-focus-within:opacity-100"
          aria-hidden="true"
        >
          <Play size={18} fill="currentColor" />
        </span>
        {showSource && (
          <span className="absolute left-2 top-2 rounded-control bg-black/65 px-1.5 py-0.5 type-micro font-semibold text-white">
            {sourceLabel(playlist.source)}
          </span>
        )}
      </div>
      {/* ★ 标题固定占 2 行高度（2026-11，治「卡片高低不齐」）：
          原来 `line-clamp-2` 只做上限——标题 1 行时卡片矮一截、
          2 行时高一截，整排看过去参差不齐，是「排版地狱」最直观的一处。
          `min-h-[2lh]` 让单行标题也占满两行，**同一排卡片必然等高**；
          同时保留 line-clamp-2 防止超长标题撑破。
          用 `lh` 单位而不是写死 px：字号变了高度自动跟着变。 */}
      <p className="mt-2 line-clamp-2 min-h-[2lh] type-caption font-semibold leading-snug">
        {playlist.name}
      </p>
      {/* ★「N 首」这一行必须**永远占位**，哪怕数字缺失（2026-11）：
          原来整个 <p> 都用 `track_count > 0` 包着，于是没有曲目数的歌单
          少一整行 —— 实测那张卡片 204px，同排其余 220px，差 16px。
          这是**数据缺失导致布局塌陷**，纯 CSS 修不了；必须让元素存在、
          只是内容为空/不可见，撑住行高。 */}
      <p className="mt-0.5 type-micro text-muted-foreground nums">
        {playlist.track_count > 0 ? `${playlist.track_count} 首` : '\u00A0'}
      </p>
    </button>
  );
}

// 「全部推荐」:把 5 个源的推荐打散混排,再按源分组展示。
// 混排是为了让首屏一眼能看到"不止两个源" —— 纯分组时 kugou/kuwo/migu 会被压到很下面。
//
// ★ 2026-11:混排行**必须设上限**（MIXED_ROW_LIMIT）。
//   实测前：140 张卡片全部渲染进一行横向滚动，`scrollWidth / clientWidth` = 24.5 倍，
//   即**要横向滚 24 屏**才能看完。一屏只显示 6 张 —— 实际没人会滑这么远，
//   那 120 张纯属浪费 DOM 与滚动距离（首页 DOM 元素 3306 个，卡片占大头）。
//   18 张 = 3 屏，覆盖了「多源混合」的表达意图，又保留了横向浏览的合理边界。
//   完整的 140 张仍可从下面的按源分组（每组 30 张）与「分类浏览」看到，内容不丢。
const MIXED_ROW_LIMIT = 18;

function aggregateTabs(tabs) {
  const mixed = [];
  const seen = new Set();
  const groups = [];
  for (const tab of tabs) {
    const list = (tab.playlists || []).filter(Boolean);
    if (list.length === 0) continue;
    groups.push({ source: tab.source, sourceName: tab.source_name || tab.source, playlists: list });
  }
  // 按各源第 1 张、第 2 张……交错,得到视觉上"多源混合"的一行
  const maxLen = Math.max(0, ...groups.map((g) => g.playlists.length));
  for (let i = 0; i < maxLen && mixed.length < MIXED_ROW_LIMIT; i += 1) {
    for (const g of groups) {
      const pl = g.playlists[i];
      if (!pl) continue;
      if (mixed.length >= MIXED_ROW_LIMIT) break;
      const key = `${pl.source}-${pl.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mixed.push(pl);
    }
  }
  return { mixed, groups };
}

function CategoryBrowser({ onOpen }) {
  const [activeSource, setActiveSource] = useState(CATEGORY_SOURCES[0]);
  const [activeCategory, setActiveCategory] = useState('');

  const categoriesQuery = useQuery(
    ['playlist-categories', CATEGORY_SOURCES],
    () => getPlaylistCategories(CATEGORY_SOURCES),
    { refetchOnWindowFocus: false, staleTime: 30 * 60 * 1000 },
  );

  const sourceTabs = useMemo(() => {
    const list = categoriesQuery.data?.sources || [];
    return list
      .map((item) => ({
        source: item.source,
        sourceName: item.source_name || item.source,
        categories: (item.categories || [])
          .filter((c) => c && c.name && !IGNORED_CATEGORY_NAMES.has(String(c.name).trim()))
          .map((c) => ({ value: String(c.id ?? c.name), label: String(c.name) })),
        error: item.error,
      }))
      .filter((item) => item.categories.length > 0 || item.error);
  }, [categoriesQuery.data]);

  const currentTab = sourceTabs.find((t) => t.source === activeSource) || sourceTabs[0];
  const effectiveCategory = activeCategory || currentTab?.categories?.[0]?.value || '';

  // 无限滚动分页。用 useInfiniteQuery 而不是自己维护 page 数组:
  // 它自带页面顺序、hasNextPage 与"正在取下一页"的状态,切换分类时自动重置,
  // 也能正确处理 React 严格模式下的重复调用。
  const playlistsQuery = useInfiniteQuery(
    ['category-playlists', currentTab?.source, effectiveCategory],
    ({ pageParam = 1 }) => getCategoryPlaylists(currentTab.source, effectiveCategory, pageParam),
    {
      enabled: !!currentTab?.source && !!effectiveCategory,
      refetchOnWindowFocus: false,
      staleTime: 15 * 60 * 1000,
      // 后端以「本页是否满额」推断 has_more,满额即认为还有 —— 这样可以一直翻。
      getNextPageParam: (lastPage, pages) => {
        const got = (lastPage?.playlists || []).length;
        if (!got) return undefined;                 // 空页 = 到底
        if (lastPage?.has_more === false) return undefined;
        return pages.length + 1;
      },
    },
  );

  const playlists = useMemo(() => {
    const seen = new Set();
    const list = [];
    for (const page of playlistsQuery.data?.pages || []) {
      for (const pl of page?.playlists || []) {
        const key = `${pl.source}-${pl.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(pl);
      }
    }
    return list;
  }, [playlistsQuery.data]);

  const {
    hasNextPage, fetchNextPage, isFetchingNextPage, isFetching,
  } = playlistsQuery;

  // 触底哨兵:进入视口就取下一页。rootMargin 提前 400px,滚到底之前就开始取,
  // 避免用户看到"到底了还在等"。
  const sentinelRef = useRef(null);
  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !hasNextPage) return undefined;
    if (typeof IntersectionObserver === 'undefined') return undefined;
    const scroller = document.getElementById('app-main');
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) {
        fetchNextPage();
      }
    }, {
      root: scroller && scroller.contains(node) ? scroller : null,
      rootMargin: '400px',
      threshold: 0,
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, playlists.length]);

  if (categoriesQuery.isLoading) {
    return <LoadingState compact title="加载分类" detail="正在读取各平台的歌单分类" />;
  }
  if (sourceTabs.length === 0) {
    return <StatusLine tone="neutral">分类暂不可用</StatusLine>;
  }

  return (
    <section aria-labelledby="home-categories">
      <SectionHeader
        id="home-categories"
        title="按分类浏览"
        hint="往下滚，自动加载更多"
        count={playlists.length > 0 ? `已加载 ${playlists.length} 张` : undefined}
        actions={(
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label="刷新分类"
            title="刷新"
            onClick={() => { categoriesQuery.refetch(); playlistsQuery.refetch(); }}
            loading={categoriesQuery.isFetching}
          >
            {!categoriesQuery.isFetching && <RefreshCw size={14} />}
          </Button>
        )}
      />

      {/* 源切换(只在多于 1 个可用源时显示) */}
      {sourceTabs.length > 1 && (
        <div className="mb-3">
          <Segmented
            value={currentTab?.source}
            onChange={(src) => { setActiveSource(src); setActiveCategory(''); }}
            options={sourceTabs.map((t) => ({ value: t.source, label: t.sourceName }))}
            size="sm"
            label="分类来源"
          />
        </div>
      )}

      {/* 分类 chips:换分类立刻重拉并回到第 1 页 */}
      {currentTab && currentTab.categories.length > 0 && (
        <div className="mb-4 flex flex-wrap gap-1.5">
          {currentTab.categories.map((cat) => {
            const active = cat.value === effectiveCategory;
            return (
              <button
                key={cat.value}
                type="button"
                onClick={() => setActiveCategory(cat.value)}
                className={cn(
                  'min-h-9 rounded-control border px-3 type-caption font-medium transition-colors duration-base',
                  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[hsl(var(--ring))]',
                  active
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border surface-control text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground',
                )}
              >
                {cat.label}
              </button>
            );
          })}
        </div>
      )}

      {currentTab?.error && <StatusLine tone="warning">{currentTab.error}</StatusLine>}

      {playlistsQuery.isLoading && (
        <LoadingState compact title="加载分类歌单" detail="正在读取该分类下的歌单" />
      )}

      {/* 网格而非横滑:上百张时横向滑动不可用,纵向滚动才符合"翻目录"的直觉 */}
      {playlists.length > 0 && (
        <div className="grid grid-cols-2 gap-x-2 gap-y-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {playlists.map((pl) => (
            <PlaylistCard
              key={`cat-${pl.source}-${pl.id}`}
              playlist={pl}
              onOpen={onOpen}
              inGrid
            />
          ))}
        </div>
      )}

      {/* 触底哨兵 + 状态 */}
      <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />
      {playlists.length > 0 && (
        <div className="mt-3 flex items-center justify-center">
          {isFetchingNextPage ? (
            <StatusLine tone="neutral" loading>正在加载更多…</StatusLine>
          ) : hasNextPage ? (
            <Button variant="outline" size="sm" onClick={() => fetchNextPage()} loading={isFetching}>
              加载更多
            </Button>
          ) : (
            <span className="type-micro text-muted-foreground">
              已经到底了（共 {playlists.length} 张）
            </span>
          )}
        </div>
      )}

      {!playlistsQuery.isLoading && !playlists.length && !playlistsQuery.isError && (
        <StatusLine tone="neutral">这个分类暂时没有取到歌单，换一个试试</StatusLine>
      )}
      {playlistsQuery.isError && (
        <StatusLine tone="error" layout="banner">加载分类歌单失败，请换一个分类或稍后重试</StatusLine>
      )}
    </section>
  );
}

export default function HomeRecommendations() {
  const [selectedPlaylist, setSelectedPlaylist] = useState(null);
  const recommendationQuery = useQuery(
    ['trending-recommend', RECOMMENDATION_SOURCES.join(',')],
    () => getRecommend(RECOMMENDATION_SOURCES),
  );
  useCachedRefresh(recommendationQuery);

  useEffect(() => onOpenPlaylist((metadata) => {
    if (metadata?.id && metadata?.source) setSelectedPlaylist(metadata);
  }), []);

  const { data, isError, isLoading, isFetching, refetch } = recommendationQuery;

  const openPlaylist = (playlist) => setSelectedPlaylist({
    id: playlist.id,
    source: playlist.source,
    name: playlist.name,
  });

  // tabs 必须自己 memo:它是 filter 产物,每次渲染都是新数组引用。
  // 若把它直接当下面 useMemo 的依赖,那个 useMemo 会在每次渲染都重算 ——
  // 等于没 memo(aggregateTabs 要做分组/去重/限条数,不是零成本)。
  const tabs = useMemo(
    () => (data?.tabs || []).filter((tab) => (tab.playlists || []).length > 0 || tab.error),
    [data],
  );
  // 依赖写 tabs 而不是 data:useMemo 体内读的是 tabs,两者虽同源,
  // 但直接依赖真正被读的值,将来 tabs 派生逻辑加输入时不会静默漏更新。
  const { mixed, groups } = useMemo(() => aggregateTabs(tabs), [tabs]);
  // ★ 副标题里的「140 张」必须是**真实总数**，不是混排行的条数。
  //   混排行有个上限（MIXED_ROW_LIMIT=18），直接用它会把「来自 5 个源的 140 张歌单」
  //   错写成「18 张」—— 用户会以为内容少了。
  //   真实总数从各源分组累加，并去掉跨源重复。
  const totalCount = useMemo(() => {
    const keys = new Set();
    for (const g of groups) {
      for (const pl of g.playlists) keys.add(`${pl.source}-${pl.id}`);
    }
    return keys.size;
  }, [groups]);
  const okSourceCount = groups.length;

  // ⚠️ 所有 hook 必须在这行「提前返回」之前调用完。
  // 这里踩过 minified React error #300(Rendered fewer hooks than expected):
  // 下面这个分支最初写在 useMemo 之前,于是「首页」(5 个 hook)与「点开歌单详情」(4 个 hook)
  // 两副渲染的 hook 数量不一致,React 直接抛错 —— 整棵树被卸载,用户看到的是全局错误边界。
  // 结论:只要组件可能在渲染间切换分支,分支判断就必须放在全部 hook 调用之后
  // (derive 出来的 mixed/groups 在详情页是白算的,但绝不能为省这点计算把 hook 挪到分支外)。
  if (selectedPlaylist) {
    // 不要再套一层 max-w/p-4:外层 AppShell 已经给了 max-w-6xl + px-4/6 py-6。
    return <PlaylistSongs meta={selectedPlaylist} onBack={() => setSelectedPlaylist(null)} />;
  }

  return (
    <div>
      <header className="mb-5">
        <h1 className="type-hero text-foreground">发现音乐</h1>
        <p className="mt-1 type-caption text-muted-foreground">
          {totalCount > 0
            ? `来自 ${okSourceCount} 个音乐源的 ${totalCount} 张歌单 · 点开即可播放、存到服务器或缓存到本机`
            : '从多个国内音乐源聚合推荐歌单'}
        </p>
      </header>

      {isLoading && (
        <LoadingState title="加载推荐" detail="正在从多个音乐源并行拉取推荐歌单" rows={3} />
      )}

      {isError && !isLoading && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4">
          <StatusLine tone="error" layout="banner">获取推荐失败</StatusLine>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => refetch()} loading={isFetching}>
            重试
          </Button>
        </div>
      )}

      {data?.cached && data?.refreshing && (
        <StatusLine tone="neutral" loading className="mb-3">正在后台更新缓存,先显示上次结果</StatusLine>
      )}

      {!isLoading && !isError && totalCount === 0 && (
        <EmptyState
          icon={Compass}
          title="暂时没有推荐内容"
          description="上游源可能繁忙，或在设置里扫码登录后可拿到更完整的推荐。"
          action={<Button variant="secondary" onClick={() => refetch()} loading={isFetching}>重新加载</Button>}
        />
      )}

      {!isLoading && totalCount > 0 && (
        <div className="space-y-7">
          {/* 混合推荐:首屏统一露出一行,避免 3 个源被压在折叠线以下
              ★ 这一行只放前 MIXED_ROW_LIMIT 张（18 = 3 屏），
                完整的在各源分组与「分类浏览」里 —— hint 要说明，
                否则用户会以为总数就是这 18 张。 */}
          <section className="home-section" aria-labelledby="home-mixed">
            <SectionHeader
              id="home-mixed"
              title="为你推荐"
              count={`${totalCount} 张`}
              hint={mixed.length < totalCount
                ? `各源推荐混排 · 先展示 ${mixed.length} 张`
                : '各源推荐混排'}
            />
            <ScrollRow label="为你推荐">
              {mixed.map((pl) => (
                <PlaylistCard key={`mixed-${pl.source}-${pl.id}`} playlist={pl} onOpen={openPlaylist} showSource />
              ))}
            </ScrollRow>
          </section>

          {/* 按源分组:想专挑某个平台时可以逐组看 */}
          {groups.map((group) => (
            // 屏幕外的分组整组跳过渲染(见 index.css .home-section)。
            // ⚠ 不要加到下面的 CategoryBrowser:它是无限滚动,哨兵在 section 内部,
            //   整组被跳过时哨兵没有几何,加载更多会永远不触发。
            <section className="home-section" key={group.source} aria-labelledby={`home-${group.source}`}>
              <SectionHeader
                id={`home-${group.source}`}
                title={group.sourceName}
                count={`${group.playlists.length} 张`}
              />
              <ScrollRow label={`${group.sourceName} 推荐歌单`}>
                {group.playlists.map((pl) => (
                  <PlaylistCard key={`${group.source}-${pl.id}`} playlist={pl} onOpen={openPlaylist} />
                ))}
              </ScrollRow>
            </section>
          ))}

          {/* 分类浏览:此前后端早已实现、前端完全没用 —— 这是内容量最大的增量 */}
          <CategoryBrowser onOpen={openPlaylist} />
        </div>
      )}

      {/* 有源失败时低调说明,不打断浏览 */}
      {tabs.filter((t) => t.error).length > 0 && (
        <StatusLine tone="warning" className="mt-4">
          {tabs.filter((t) => t.error).map((t) => `${sourceLabel(t.source)}:${t.error}`).join(' · ')}
        </StatusLine>
      )}
    </div>
  );
}
