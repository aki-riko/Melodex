import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from './cn';
import Portal from './Portal';
import { computeMenuPosition, pickBoundary, VIEWPORT_MARGIN } from './menuPosition';

// 弹出菜单基础件(行内"更多操作"、侧栏"+"、播放模式等)。
// 历史问题:各处手写定位,出现多个真实叠层 bug:
//   · MyPlaylist 的「更多」下拉用 z-40,与播放条同层且 DOM 更早 → 被播放条盖住;
//   · Sidebar 的「+」菜单用固定坐标 + 内联背景色(#282828)绕过 token;
//   · 边界选择错了两次:先无条件用 #app-main(侧栏按钮不在其中 → 被推进主区);
//     再改成"不在主区就用视口"(→ 菜单越过侧栏右分割线,压到主内容区上);
//   · panelWidth 写死 240、高度估算 260 → 窄屏右侧溢出、底部误判;
//   · 只在打开那一刻算一次 → 滚动时菜单脱钩。
//
// 现在的规则:边界 = **锚点最近的裁切祖先**(侧栏 aside / 主内容区 #app-main)。
// 也就是"菜单只能出现在它所属的那个面板里",以面板边缘(如侧栏分割线)为切线。
// 找不到裁切祖先、或容器比面板还窄时才退回视口。
// 几何计算在 ./menuPosition.js,带契约测试(scripts/menuPosition.test.mjs)。
//
// 用法:
//   <Menu trigger={({open, toggle, ref}) => <button ref={ref} onClick={toggle}>…</button>}
//         open={open} onClose={...}>
//     <MenuItem …/>
//   </Menu>
// 或直接受控使用 <MenuPopover anchorRef open onClose>{...}</MenuPopover>

const ESTIMATED_HEIGHT = 260;

const CLIPPING_OVERFLOW = new Set(['auto', 'scroll', 'hidden', 'clip']);

// 从锚点向上找最近的"裁切祖先" —— overflow 非 visible 且已有实际尺寸的元素。
// 侧栏 aside(overflow-y-auto)与主内容区 #app-main(overflow-y-auto)都会被找到,
// 于是侧栏菜单以侧栏分割线为界、行内菜单以主内容区为界,规则统一。
function findClippingRect(anchor) {
  let el = anchor?.parentElement;
  while (el && el !== document.body && el !== document.documentElement) {
    const style = window.getComputedStyle(el);
    const clips = CLIPPING_OVERFLOW.has(style.overflowX) || CLIPPING_OVERFLOW.has(style.overflowY);
    if (clips) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      }
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * @param {object} props
 * @param {boolean} [props.spillRight]
 *   允许菜单越过所属面板、向右展开。默认 false(严格裁在面板内)。
 *
 *   为什么需要这个开关:侧栏只有 240px,而「+」菜单近 192px ——
 *   "不越过侧栏分割线"与"在按钮右边"在数学上无法同时成立。
 *   用户明确选择了:这类工具栏「+」菜单向右展开、允许盖在内容区上
 *   (也避免向左展开时压住「我的歌单」列表本身)。
 *   行内「更多」菜单在主内容区(足够宽),保持默认的裁切行为。
 */
export function MenuPopover({
  anchorRef, open, onClose, align = 'end', width = 'w-60', className = '', children, spillRight = false,
  // 面板的 ARIA 角色可覆盖:普通菜单是 menu;Combobox(ui/Combobox.js)是
  // 多选下拉,面板语义为 listbox,选项为 option —— 角色写死成 menu 会让读屏
  // 把复选框念成菜单项,选中态也读不出来。
  role = 'menu', ariaLabel,
}) {
  const panelRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0, placement: 'down' });

  // 定位:实测面板自身尺寸,而不是按 240/260 猜。
  // 调用方 width 从 w-48(192) 到 w-64(256) 不等 —— 写死 240 会
  // 右侧溢出 8~16px,并与按钮对不齐。
  const reposition = useCallback(() => {
    const anchor = anchorRef?.current;
    if (!anchor) return;

    const panel = panelRef.current;
    const panelWidth = panel?.offsetWidth || 240;
    const panelHeight = panel?.offsetHeight || ESTIMATED_HEIGHT;

    const viewport = {
      top: 0,
      bottom: window.innerHeight,
      left: 0,
      right: window.innerWidth,
    };

    // spillRight:显式放弃裁切祖先,直接以视口为界 —— 菜单因此可以伸到面板外。
    const boundary = spillRight
      ? viewport
      : pickBoundary({
        clippingRect: findClippingRect(anchor),
        viewport,
        panelWidth,
        margin: VIEWPORT_MARGIN,
      });

    const next = computeMenuPosition({
      anchorRect: anchor.getBoundingClientRect(),
      boundary,
      panelWidth,
      panelHeight,
      align,
      margin: VIEWPORT_MARGIN,
    });
    setPos(next);
  }, [anchorRef, align, spillRight]);

  // 首帧先粗定位(此时还量不到面板尺寸),下一帧拿到真实尺寸后再精确定位。
  useLayoutEffect(() => {
    if (!open || !anchorRef?.current) return;
    reposition();
    const raf = window.requestAnimationFrame(reposition);
    return () => window.cancelAnimationFrame(raf);
  }, [open, anchorRef, reposition]);

  // 菜单开着时页面滚动/窗口变化,菜单必须跟着走。
  // 早先只在打开那一刻算一次,于是滚动列表时菜单会「脱钩」留在原地 ——
  // 长列表里非常容易复现。
  useEffect(() => {
    if (!open) return undefined;
    const scroller = document.getElementById('app-main');
    const onScrollOrResize = () => reposition();
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    if (scroller) scroller.addEventListener('scroll', onScrollOrResize, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
      if (scroller) scroller.removeEventListener('scroll', onScrollOrResize);
    };
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (panelRef.current?.contains(event.target)) return;
      if (anchorRef?.current?.contains(event.target)) return;
      onClose?.();
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose?.();
        anchorRef?.current?.focus?.();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onClose, anchorRef]);

  if (!open) return null;

  // ⚠ 必须挂到 body(Portal)再定位,原因见 ./Portal.js 的注释:
  // 页面 header / 列表行带 page-enter / item-enter 动画残留的 `transform: translateY(0)`
  // (fill-mode:both 会让它永久生效),它们会成为 position:fixed 的 containing block。
  // 这里的 top/left 是 computeMenuPosition 算出的**视口坐标**,一旦被祖先的坐标系
  // 接管就会整体偏移 —— 用户实测:「更多」菜单跑到按钮右下几百像素外。
  // 挂 body 之后没有任何祖先能改坐标系,fixed 永远相对视口,与计算口径一致。
  return (
    <Portal>
      <div
        ref={panelRef}
        role={role}
        aria-label={ariaLabel}
        style={{
          position: 'fixed',
          // top 是面板真实上边缘(向上展开时 computeMenuPosition 已减掉面板高度)。
          // 这里**刻意不写 transform 参与定位**:CSS 动画(animation origin)的优先级
          // 高于内联 style,而 .fluent-flyout-in 的 fill-mode:both 会让终态
          // translateY(0) 永久覆盖内联值 —— 曾经就是靠 translateY(-100%) 顶上去的,
          // 结果向上展开时面板反而按 top 往下铺、整块盖住按钮。
          top: pos.top,
          left: pos.left,
        }}
        className={cn(
          'z-popover overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-popover',
          width,
          'fluent-flyout-in',
          className,
        )}
      >
        {children}
      </div>
    </Portal>
  );
}

export function MenuItem({ icon: Icon, label, hint, onClick, disabled, danger, busy }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'flex min-h-touch w-full items-center gap-3 px-3 py-2 text-left type-body transition-colors duration-base',
        'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[hsl(var(--ring))]',
        'disabled:cursor-not-allowed disabled:opacity-45',
        danger ? 'text-destructive-text hover:bg-destructive/10' : 'text-foreground hover:bg-secondary',
      )}
    >
      {Icon && (
        <Icon
          size={16}
          className={cn('flex-shrink-0', busy && 'animate-pulse')}
          aria-hidden="true"
        />
      )}
      <span className="min-w-0">
        <span className="block truncate font-medium">{label}</span>
        {hint && <span className="block truncate type-micro text-muted-foreground">{hint}</span>}
      </span>
    </button>
  );
}

export function MenuDivider() {
  return <div className="my-1 h-px bg-border" role="separator" />;
}

/**
 * 受控菜单:管理 anchorRef 与 open 状态,渲染触发器 + 面板。
 * renderTrigger 收到 ({ ref, open, toggle, aria }) —— 务必把 aria 摊到按钮上。
 */
export default function Menu({ renderTrigger, children, align = 'end', width }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef(null);
  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      {renderTrigger({
        ref: anchorRef,
        open,
        toggle: () => setOpen((v) => !v),
        close,
        aria: {
          'aria-haspopup': 'menu',
          'aria-expanded': open,
        },
      })}
      <MenuPopover anchorRef={anchorRef} open={open} onClose={close} align={align} width={width}>
        {typeof children === 'function' ? children({ close }) : children}
      </MenuPopover>
    </>
  );
}
