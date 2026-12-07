import { memo, useCallback, useEffect, useState, lazy, Suspense } from 'react';
import { QueryClient, QueryClientProvider } from 'react-query';
import { WifiOff } from 'lucide-react';
import { Sidebar, MobileTabBar } from './components/Sidebar';
import TopBar from './components/TopBar';
import HomeRecommendations from './components/HomeRecommendations';
import AuthGate from './components/AuthGate';
import { onDownloadSearch } from './services/downloadBus';
import { PlayerProvider, PlayerBar, usePlayer } from './contexts/PlayerContext';
import { CollectionsProvider } from './contexts/CollectionsContext';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { ServerDownloadsProvider } from './contexts/ServerDownloadsContext';
import { FeedbackProvider } from './contexts/FeedbackContext';
import { ThemeProvider } from './theme/ThemeContext.jsx';
import AddToPlaylistModal from './components/AddToPlaylistModal';
import LoadingState from './components/LoadingState';

// ===== 按路由代码分割（2026-11）=====
//
// ★ 为什么：实测主包 **586KB（gzip 187KB）**，全部页面打成一个 chunk。
//   用户打开首页时只看到 HomeRecommendations，却要下载设置页、下载页、
//   离线页、用户管理、帮助页的全部代码。
//
// ★ 拆分边界如何定（不是随便切的）：
//   【保留静态 import — 首屏必需】
//     · Sidebar / TopBar：每页都在，切了反而多一次请求
//     · HomeRecommendations：默认页（section='Home'）
//     · AuthGate：未登录时首屏就渲染，必须同步
//     · AddToPlaylistModal：SongRow 的「+」随时触发，且体量小
//     · LoadingState：懒加载 chunks 自己的 fallback 要用，**不能自己也懒加载**
//   【改成 lazy() — 只在进那个页面时才加载】
//     其余 8 个页面组件。
//
// ★ 关键约束：`LoadingState` 必须是**静态**的 —— 它是下面 `<Suspense fallback>`
//   的内容。若把它也 lazy 掉，fallback 本身又需要异步加载，会出现
//   「fallback 的 fallback」死循环式空屏。
//
// ★ 另一点：Suspense 边界只包**内容区**，不包 Sidebar/TopBar/PlayerBar ——
//   否则切页时整个外壳闪一下，体验比不拆更差。
// 路由 → 动态 import 的唯一清单。lazy() 与预取共用同一批 loader:
// import() 的模块由浏览器/打包器缓存,预取过之后再 lazy 加载是同步命中,
// 不会产生第二次请求。
const ROUTE_LOADERS = {
  Download: () => import('./components/Download'),
  Settings: () => import('./components/Settings'),
  MyPlaylist: () => import('./components/MyPlaylist'),
  Recent: () => import('./components/RecentlyPlayed'),
  Local: () => import('./components/LocalMusic'),
  Offline: () => import('./components/OfflineMusic'),
  Users: () => import('./components/UserManagement'),
  FAQ: () => import('./components/HelpPage'),
  More: () => import('./components/MorePage'),
};

const Download = lazy(ROUTE_LOADERS.Download);
const Settings = lazy(ROUTE_LOADERS.Settings);
const MyPlaylist = lazy(ROUTE_LOADERS.MyPlaylist);
const RecentlyPlayed = lazy(ROUTE_LOADERS.Recent);
const LocalMusic = lazy(ROUTE_LOADERS.Local);
const OfflineMusic = lazy(ROUTE_LOADERS.Offline);
const UserManagement = lazy(ROUTE_LOADERS.Users);
const HelpPage = lazy(ROUTE_LOADERS.FAQ);
const MorePage = lazy(ROUTE_LOADERS.More);
import CredentialNotice from './components/CredentialNotice';
import ErrorBoundary from './ui/ErrorBoundary';
import { useBackNavigation, setRouteBackResolver } from './contexts/backNavigation.js';
import { pushRouteEntry, goBackInApp, ROUTE_DEPTH_KEY } from './contexts/routeHistory.js';
import { PageSearchFilterProvider } from './contexts/pageSearchFilter.js';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      staleTime: 5 * 60 * 1000,
    },
  },
});

const VALID_SECTIONS = ['Home', 'Download', 'Settings', 'FAQ', 'MyPlaylist', 'Recent', 'Local', 'Offline', 'Users', 'More'];
// hash 形如 #myplaylist 或 #myplaylist/123(歌单 id);section 取第一段。
const routeFromHash = () => {
  const parts = (window.location.hash || '').replace(/^#/, '').split('/');
  const h = (parts[0] || '').toLowerCase();
  return {
    section: VALID_SECTIONS.find((s) => s.toLowerCase() === h) || 'Home',
    subPath: parts[1] || null,
  };
};

// AppShell:已登录后的主应用布局。
function AppShell() {
  const { isAdmin, offline } = useAuth();
  // 主滚动区底部留白取决于底栏实际占用(播放条/迷你条 + 提示行), 见 index.css 的 .app-main。
  const { nowPlaying, notice } = usePlayer();
  const [route, setRoute] = useState(routeFromHash);
  const { section: currentSection, subPath: currentSubPath } = route;
  const [downloadRequest, setDownloadRequest] = useState(null);

  // 首次挂载:把当前页标记成"本次会话的入口页"(深度 0)。
  //
  // 为什么需要:hash 路由里用户可能带着 #myplaylist/7 深链接直接进来,
  // 或者刷新到某一子页 —— 这时 history.state 是 null。不显式标 0 的话,
  // readRouteDepth 会把 null 当 0(行为正确),但**深链接页面上"是否还能后退"**
  // 就失去了明确语义;标一次之后,后续 pushRouteEntry 的 +1 才有可靠基线。
  // 用 replaceState 而不是 pushState:入口页不该多出一条历史。
  useEffect(() => {
    if (window.history.state?.[ROUTE_DEPTH_KEY] != null) return;
    window.history.replaceState({ [ROUTE_DEPTH_KEY]: 0 }, '', window.location.href);
  }, []);

  // 路由同步。两个来源都要听,缺一个就会出现"URL 变了页面没变":
  //   · hashchange —— 手动改 hash(深链接、外部跳转、部分老入口);
  //   · popstate   —— 用 pushState 写的历史(本站 navigate)在后退/前进时
  //                   **只派发 popstate,不派发 hashchange**。
  // 只监听 hashchange 的话,按返回键 URL 会变但页面停在原处 —— 真机踩过。
  useEffect(() => {
    const syncRoute = () => setRoute(routeFromHash());
    window.addEventListener('hashchange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    return () => {
      window.removeEventListener('hashchange', syncRoute);
      window.removeEventListener('popstate', syncRoute);
    };
  }, []);

  // 稳定引用:memo 化的 PageContent / Sidebar / TopBar 全靠它命中。
  // 若每次渲染现造一个新函数,切页时外壳与内容区会整棵重渲染 ——
  // 大列表上一次就够卡一下,而播放器状态变化会让它反复发生。
  //
  // 不依赖任何 state:只写 setRoute / history / scroll,全部是稳定 API。
  const navigate = useCallback((section, subPath) => {
    setRoute({ section, subPath: subPath != null ? String(subPath) : null });
    // 目标 hash:有 subPath 则 #section/sub(如 #myplaylist/123),否则 #section
    const targetHash = subPath != null ? `${section.toLowerCase()}/${subPath}` : section.toLowerCase();
    if (window.location.hash.replace(/^#/, '') !== targetHash) {
      // 用 pushState 而不是 location.hash=:后者带不了 state,而"返回上一页"
      // 需要靠 state 里的深度标记区分站内层级(见 routeHistory.js)。
      pushRouteEntry(targetHash);
    }
    const scroller = document.getElementById('app-main');
    // 切页直接跳回顶部:新页面本身有淡入,再叠一段平滑滚动会让长页面"滚边出现",显得发飘。
    if (scroller) scroller.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  // ★ 预取其余页面的 chunk(2026-12,用户报「切页面的时候卡」)。
  //
  // 症状:第一次点「设置/找歌/已下载」时,内容区先闪一下「正在载入」——
  // 那不是数据慢(react-query 有缓存),而是页面代码本身还在下载。
  // 浏览器空闲时把 9 个 chunk 全部预热后,首次切页就是同步命中,
  // Suspense 的 fallback 基本不再出现。
  //
  // 三条约束:
  //   · requestIdleCallback 让路给首屏(首屏渲染完、浏览器有空才跑);
  //   · 省流量/2G 下跳过 —— 这是"更快"不是"必需",不该替用户花流量;
  //   · 失败静默 —— 预取失败无所谓,切页时 lazy() 会自己再取一次。
  useEffect(() => {
    const conn = navigator.connection;
    if (conn?.saveData) return undefined;
    if (conn?.effectiveType && /(^|-)2g$/i.test(conn.effectiveType)) return undefined;

    const prefetch = () => {
      Object.values(ROUTE_LOADERS).forEach((load) => {
        // 预取失败无所谓:切页时 lazy() 会自己再取一次
        load().catch(() => {});
      });
    };
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(prefetch, { timeout: 3000 });
      return () => window.cancelIdleCallback?.(handle);
    }
    const timer = setTimeout(prefetch, 1500);
    return () => clearTimeout(timer);
  }, []);

  // 发现页/全局搜索「去下载」→ 切到下载页并预填搜索词
  useEffect(() => {
    return onDownloadSearch((keyword) => {
      setDownloadRequest({ keyword, ts: Date.now() });
      navigate('Download');
    });
  }, [navigate]);

  // 离线模式只开放本机缓存页,避免首页/搜索/歌单页自动请求后端。
  // 非管理员访问用户管理页 → 回首页(防直接改 hash 进入)。
  // 「更多」页里的入口(最近播放/设置/歌单)都要打后端,离线时同样归到离线页。
  const section = offline ? 'Offline' : (currentSection === 'Users' && !isAdmin ? 'Home' : currentSection);
  const activeSubPath = section === 'MyPlaylist' ? currentSubPath : null;

  // 返回键:浮层都收完之后,沿**历史**退回上一页;退不动了才交给系统退出。
  //
  // 这里踩过一个坑,记下来别再犯:第一版写的是"不在首页就 navigate('Home')",
  // 于是从歌单点进去按返回,不管从哪来都一律掉回首页 —— 用户报的正是这个。
  // "上一页"必须沿真实历史后退,不能猜一个固定目标。
  //
  // 判断依据是 history.state 里的深度标记(见 routeHistory.js):
  // APK 是外壳加载远端站,history.length 包含外部跳转,拿它判断必然误判。
  useEffect(() => setRouteBackResolver(() => {
    // 站内还有上一页 → 后退。浏览器/WebView 会派发 popstate,
    // 上面那个同步 effect 监听了 popstate,路由随之更新。
    // 已经是本次会话的入口页(深度 0)→ 不消费,让系统退出/退到后台。
    return goBackInApp();
  }), []);

  return (
    <PageSearchFilterProvider>
    <>
      {/* 键盘用户第一个 Tab 就能跳过侧栏直达主内容(全站此前无此能力)。
          注意不能只靠 href="#app-main":本应用是哈希路由,改 hash 会触发
          hashchange → routeFromHash() 不认识 app-main → 兜底回 Home,
          用户按"跳到主内容"反而被弹回首页、还丢掉 #myplaylist/<id> 深链接。
          所以这里 preventDefault,只做"聚焦 + 滚到顶"。 */}
      <a
        href="#app-main"
        className="skip-link"
        onClick={(event) => {
          event.preventDefault();
          const main = document.getElementById('app-main');
          if (!main) return;
          main.focus();
          main.scrollTo({ top: 0, behavior: 'auto' });
        }}
      >
        跳到主内容
      </a>
      {/* app-shell:左侧固定栏 + 右侧(顶栏+滚动主区);底部播放条与移动 Tab 固定 */}
      <div className="app-shell flex overflow-hidden bg-background text-foreground">
        <Sidebar currentSection={section} currentSubPath={activeSubPath} onNavigate={navigate} />
        <div className="flex-grow flex flex-col min-w-0">
          <TopBar currentSection={section} onNavigate={navigate} />
          {offline && (
            <div className="flex items-center gap-2 border-b border-primary/30 bg-primary/10 px-4 md:px-6 py-2 type-caption text-primary">
              <WifiOff size={16} aria-hidden="true" />
              <span>离线模式:只播放本机缓存</span>
            </div>
          )}
          {/* 凭证过期/即将过期提示。放在离线横幅同一位置 ——
              这类"能力降级"信息应该常驻可见,而不是埋在设置页里。 */}
          <CredentialNotice />
          <main
            id="app-main"
            tabIndex={-1}
            className={`flex-grow overflow-y-auto scroll-area app-main ${
              nowPlaying ? 'app-main--playing' : ''
            } ${notice ? 'app-main--notice' : ''}`}
          >
            <PageContent
              section={section}
              activeSubPath={activeSubPath}
              downloadRequest={downloadRequest}
              isAdmin={isAdmin}
              navigate={navigate}
            />
          </main>
        </div>
      </div>
      <PlayerBar />
      <MobileTabBar currentSection={section} currentSubPath={activeSubPath} onNavigate={navigate} />
      <AddToPlaylistModal />
    </>
    </PageSearchFilterProvider>
  );
}

// 内容区独立成 memo 组件。
//
// 为什么(2026-12 切页性能):AppShell 订阅了 nowPlaying / notice ——
// 切歌、播放器提示、离线横幅都会让 AppShell 重渲染,而它的 children 里
// 是整页内容(搜索 50 首、歌单几百首)。不隔离的话,每次播放器状态变化
// 都要把整棵内容树 diff 一遍;和切页时的全量挂载叠在一起,就是用户感知到的"卡"。
//
// props 全是原始值或稳定引用(navigate 已 useCallback):
// 只有真正切页 / 触发搜索跳转时才会重渲染。
const PageContent = memo(function PageContent({
  section, activeSubPath, downloadRequest, isAdmin, navigate,
}) {
  return (
    <Suspense
      fallback={(
        <div className="container mx-auto px-4 md:px-6 py-6 max-w-6xl">
          <LoadingState
            title="正在载入"
            detail="首次进入这个页面需要加载对应代码"
            rows={3}
          />
        </div>
      )}
    >
      {/* key 用 section+subPath:切页时容器重挂载,动画才会重新播放。
          若只加 className,React 复用同一节点,animation 只在首次生效。
          动画定义在 index.css 的 .fluent-page-enter(容器淡入 + 内部块错峰 3px 上浮,
          var(--motion-base)=180ms),并已被 prefers-reduced-motion 覆盖。
          设计换过三次,来龙去脉见 index.css「Fluent 动效系统」与 fluentMotion.test.mjs 第 6 节。 */}
      <div
        key={`${section}/${activeSubPath || ''}`}
        className="container mx-auto px-4 md:px-6 py-6 max-w-6xl fluent-page-enter"
      >
        {section === 'Home' && <HomeRecommendations />}
        {section === 'Download' && <Download downloadRequest={downloadRequest} />}
        {section === 'Settings' && <Settings />}
        {section === 'MyPlaylist' && <MyPlaylist />}
        {section === 'Recent' && <RecentlyPlayed />}
        {section === 'Local' && <LocalMusic />}
        {section === 'Offline' && <OfflineMusic />}
        {section === 'Users' && isAdmin && <UserManagement />}
        {section === 'FAQ' && <HelpPage />}
        {section === 'More' && <MorePage onNavigate={navigate} />}
      </div>
    </Suspense>
  );
});

// AuthedApp:根据登录态决定渲染登录页还是主应用。
function AuthedApp() {
  const { loading, authenticated } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background text-muted-foreground">
        <LoadingState
          title="启动 Melodex"
          detail="正在恢复登录态和播放器状态"
          compact
          showRows={false}
          className="w-[min(28rem,calc(100vw-2rem))]"
        />
      </div>
    );
  }
  if (!authenticated) {
    return <AuthGate />;
  }
  return (
    <CollectionsProvider>
      <ServerDownloadsProvider>
        <PlayerProvider>
          <AppShell />
        </PlayerProvider>
      </ServerDownloadsProvider>
    </CollectionsProvider>
  );
}

function App() {
  // 返回键接线必须在根部挂一次(浏览器 popstate + 安卓原生事件 → 统一返回栈)。
  // 放在 App 而不是 AppShell:登录页(未鉴权)也会有弹层,同样需要返回键生效。
  useBackNavigation();

  return (
    // ErrorBoundary 必须在最外层:任何 Provider 内部组件渲染抛错都要被兜住,
    // 否则整棵树卸载 → 白屏(历史上真实发生过)。
    <ErrorBoundary>
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <FeedbackProvider>
              <AuthedApp />
            </FeedbackProvider>
          </AuthProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
