import { memo, useState } from 'react';
import {
  Clock, Download, HardDriveDownload, HelpCircle, Home, LogOut, Menu,
  Music, Search, Settings, Users,
} from 'lucide-react';
import { useCollections } from '../contexts/CollectionsContext';
import { useAuth } from '../contexts/AuthContext';
import { requestOpenPlaylist } from '../services/playlistBus';
import { PlaylistCreateForm, PlaylistCreateMenu } from './PlaylistCreateMenu';
import { cn } from '../ui/cn';

// 导航项:桌面左栏分组展示,移动端取 primary 的几项做底部 Tab
const GROUPS = [
  {
    title: '发现',
    items: [{ key: 'Home', label: '首页', icon: Home, primary: true }],
  },
  {
    title: '找歌',
    items: [{ key: 'Download', label: '搜索下载', icon: Search, primary: true, mobileLabel: '找歌' }],
  },
  {
    title: '曲库',
    items: [
      { key: 'Local', label: '已下载', icon: Download, primary: true, mobileLabel: '曲库' },
      { key: 'Offline', label: '离线音乐', icon: HardDriveDownload, primary: true, mobileLabel: '离线' },
      { key: 'Recent', label: '最近播放', icon: Clock },
    ],
  },
  {
    title: '更多',
    items: [
      { key: 'Settings', label: '设置', icon: Settings },
      { key: 'FAQ', label: '帮助', icon: HelpCircle },
    ],
  },
];

const MOBILE_TABS = GROUPS.flatMap((g) => g.items).filter((i) => i.primary);

// 桌面左侧固定栏
//
// memo(2026-12 切页性能):AppShell 会因播放器状态/提示条重渲染,每次都会
// 把新 props 传下来;而这里真正会变的只有 currentSection / currentSubPath。
// 歌单列表订阅的是 CollectionsContext,数据变化时照样更新 ——
// memo 挡住的只是"与侧栏无关的父级重渲染"。onNavigate 已在父级 useCallback 稳定。
export const Sidebar = memo(function Sidebar({ currentSection, currentSubPath, onNavigate }) {
  const { user, isAdmin, logout, desktop } = useAuth();
  return (
    <aside className="hidden h-full w-60 flex-shrink-0 flex-col overflow-y-auto scroll-area border-r border-border surface-rail lg:flex">
      <a
        href="#home"
        onClick={(e) => { e.preventDefault(); onNavigate('Home'); }}
        className="px-5 py-5 type-hero text-primary transition-opacity duration-base hover:opacity-80"
        aria-label="Melodex 首页"
      >
        Melo<span className="text-foreground">dex</span>
      </a>

      <nav className="flex-grow px-2" aria-label="主导航">
        {GROUPS.map((g) => (
          <div key={g.title} className="mb-4">
            <div className="mb-1 px-3 type-micro font-bold uppercase tracking-wider text-muted-foreground">
              {g.title}
            </div>
            {g.items.map((it) => {
              const Icon = it.icon;
              const active = currentSection === it.key;
              return (
                <a
                  key={it.key}
                  href={`#${it.key.toLowerCase()}`}
                  onClick={(e) => { e.preventDefault(); onNavigate(it.key); }}
                  className={cn(
                    'fluent-nav-item fluent-pressable flex min-h-touch items-center gap-3 rounded-md px-3 type-body font-medium',
                    'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[hsl(var(--ring))]',
                    active
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
                  )}
                  aria-current={active ? 'page' : undefined}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{it.label}</span>
                  {/* 选中竖条不在这里画:index.css 的 [aria-current="page"]::before
                      已经统一提供了(纯 CSS 增强,全站生效)。之前本鱼在这里又加了一条
                      <span>,结果侧栏出现**两条并排的竖条**,已删除。 */}
                </a>
              );
            })}
            {g.title === '更多' && isAdmin && (
              <a
                href="#users"
                onClick={(e) => { e.preventDefault(); onNavigate('Users'); }}
                className={cn(
                  'flex min-h-touch items-center gap-3 rounded-md px-3 type-body font-medium transition-colors duration-base',
                  currentSection === 'Users'
                    ? 'bg-secondary text-foreground'
                    : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
                )}
                aria-current={currentSection === 'Users' ? 'page' : undefined}
              >
                <Users size={18} aria-hidden="true" />
                <span>用户管理</span>
              </a>
            )}
          </div>
        ))}
        <PlaylistNav currentSection={currentSection} currentSubPath={currentSubPath} onNavigate={onNavigate} />
      </nav>

      {user && (
        <div className="flex items-center gap-2 border-t border-border px-3 py-3">
          <div className="min-w-0 flex-grow">
            <p className="truncate type-body font-semibold">{user.username}</p>
            <p className="type-micro text-muted-foreground">{user.role === 'admin' ? '管理员' : '普通用户'}</p>
          </div>
          {!desktop && (
            <button
              type="button"
              onClick={logout}
              className="flex flex-shrink-0 h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors duration-base hover:bg-secondary hover:text-foreground"
              title="退出登录"
              aria-label="退出登录"
            >
              <LogOut size={18} />
            </button>
          )}
        </div>
      )}
    </aside>
  );
});

// 侧栏自建歌单列表
function PlaylistNav({ currentSection, currentSubPath, onNavigate }) {
  const { collections } = useCollections();
  const [creating, setCreating] = useState(false);
  const activeCollectionId = currentSection === 'MyPlaylist' && currentSubPath != null ? String(currentSubPath) : null;

  const openNew = (c, nm) => {
    if (c && c.id != null) {
      onNavigate('MyPlaylist', c.id);
      requestOpenPlaylist({ collectionId: c.id, name: nm || c.name, kind: c.kind });
    }
  };

  return (
    <div className="mb-4 border-t border-border pt-4">
      <div className="mb-1 flex items-center justify-between px-3">
        <span className="type-micro font-bold uppercase tracking-wider text-muted-foreground">我的歌单</span>
        {/* 新建/导入是桌面侧栏与移动端「更多」页**共用**的组件(2026-12 修
            「手机没法导入歌单」——此前这套菜单只在这里,移动端完全没有入口)。
            侧栏只有 240px、菜单约 192px,"留在侧栏内"与"在按钮右边"数学上
            无法同时成立;按用户选择:这类工具栏「+」菜单向右展开、允许盖到
            内容区上 —— 好处是也不会向左展开、把下面的歌单列表整片盖住。 */}
        <PlaylistCreateMenu
          onNavigate={onNavigate}
          onCreateRequest={() => setCreating(true)}
          onImported={openNew}
          spillRight
        />
      </div>

      {creating && (
        <PlaylistCreateForm
          className="mb-2 px-3"
          onCreated={(c, nm) => { setCreating(false); openNew(c, nm); }}
          onCancel={() => setCreating(false)}
        />
      )}

      {collections.length === 0 && !creating && (
        <p className="px-3 type-micro text-muted-foreground/70">点 + 新建或导入歌单</p>
      )}

      {collections.map((c) => {
        const active = activeCollectionId === String(c.id);
        return (
          <button
            key={c.id}
            type="button"
            onClick={() => {
              onNavigate('MyPlaylist', c.id);
              requestOpenPlaylist({ collectionId: c.id, name: c.name, kind: c.kind });
            }}
            className={cn(
              'flex min-h-9 w-full items-center gap-3 rounded-md px-3 type-caption transition-colors duration-base',
              active
                ? 'bg-secondary text-foreground'
                : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
            )}
            title={c.name}
            aria-current={active ? 'page' : undefined}
          >
            <Music size={16} className="flex-shrink-0" aria-hidden="true" />
            <span className="truncate">{c.name}</span>
          </button>
        );
      })}
    </div>
  );
}
// 移动端底部 Tab 栏。
//
// 「更多」以前是弹出半屏抽屉(fixed bottom sheet)。现在改成**一级页面**
// (#more,见 MorePage.js):那一页要放导航入口 + 我的歌单全列表,
// 抽屉的 75vh 高度上限会让歌单一多就变成嵌套滚动,而且它没有真实 URL。
// 改成页面后:内容用整页高度、可直达/刷新/前进后退、返回键天然可用,
// 也与桌面侧栏语义一致 —— 底部 Tab 是「页面切换器」,不是弹层开关。
// currentSubPath 属 props 契约(父组件会传),当前 UI 未用到,按 _ 前缀约定显式表示"收下不用"。
  export const MobileTabBar = memo(function MobileTabBar({ currentSection, currentSubPath: _currentSubPath, onNavigate }) {
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-tabbar flex items-stretch border-t border-border surface-dock lg:hidden"
      style={{
        // ★ 2026-11-26: 高度改读 CSS token（--mobile-tabbar-h / --safe-bottom），
        //   不再写死 3.25rem + env(...)。原来这个数字在四处各写一遍
        //   （这里 / 迷你条 bottom / .app-main 的两条预留规则），
        //   改底栏高度必须四处同改，漏一处就会出现内容被盖住或底部多一截空白。
        //   详见 index.css「安全区 token」一节。
        height: 'calc(var(--mobile-tabbar-h) + var(--safe-bottom))',
        paddingBottom: 'var(--safe-bottom)',
        // 横屏刘海：底栏两端也要避开挖孔/圆角，竖屏时为 0 无副作用。
        paddingLeft: 'var(--safe-left)',
        paddingRight: 'var(--safe-right)',
      }}
      aria-label="底部导航"
    >
      {MOBILE_TABS.map((it) => {
        const Icon = it.icon;
        const active = currentSection === it.key;
        return (
          <a
            key={it.key}
            href={`#${it.key.toLowerCase()}`}
            onClick={(e) => { e.preventDefault(); onNavigate(it.key); }}
            className={cn(
              'fluent-pressable flex flex-1 flex-col items-center justify-center gap-0.5 type-micro',
              'transition-colors duration-base',
              active ? 'text-primary' : 'text-muted-foreground',
            )}
            aria-current={active ? 'page' : undefined}
          >
            {/* 选中时图标轻微放大:比只改颜色更容易被"扫一眼"发现,
                也和 Windows 11 底部导航的反馈一致。 */}
            <Icon
              size={20}
              aria-hidden="true"
              className={cn('transition-transform duration-base ease-emphasized', active && 'scale-110')}
            />
            <span>{it.mobileLabel || it.label}</span>
          </a>
        );
      })}
      {/* 「更多」同样是一级页面,所以用 <a> + aria-current=page,
          而不是按钮 + aria-expanded(后者表达"弹层已展开")。 */}
      <a
        href="#more"
        onClick={(e) => { e.preventDefault(); onNavigate('More'); }}
        className={cn(
          'fluent-pressable flex flex-1 flex-col items-center justify-center gap-0.5 type-micro',
          'transition-colors duration-base',
          currentSection === 'More' ? 'text-primary' : 'text-muted-foreground',
        )}
        aria-current={currentSection === 'More' ? 'page' : undefined}
      >
        <Menu
          size={20}
          aria-hidden="true"
          className={cn('transition-transform duration-base ease-emphasized', currentSection === 'More' && 'scale-110')}
        />
        <span>更多</span>
      </a>
    </nav>
  );
});
