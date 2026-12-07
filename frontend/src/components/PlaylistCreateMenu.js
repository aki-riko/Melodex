import { useEffect, useRef, useState } from 'react';
import { Download, Music, Plus } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useCollections } from '../contexts/CollectionsContext';
import { useFeedback } from '../contexts/FeedbackContext';
import { useM3UImport } from '../hooks/useM3UImport';
import { broadcastImportProgress } from '../services/importProgressBus';
import ImportPlaylistModal from './ImportPlaylistModal';
import { MenuItem, MenuPopover } from '../ui/Menu';
import { cn } from '../ui/cn';

// 「我的歌单」的新建 / 导入入口,桌面侧栏与移动端「更多」页共用。
//
// ★ 2026-12 修「手机没法导入歌单」:这套「+」菜单原先**只写在桌面侧栏**
//   (Sidebar 的 PlaylistNav)里,移动端「更多」页只有歌单列表,没有任何
//   新建/导入入口,空状态文案甚至写着「可以在桌面端…新建」—— 等于手机上
//   根本不可能建歌单、导入 m3u、或从平台导入歌单。
//   现在逻辑收敛到这里,两处渲染同一个组件;以后加导入方式只改这一个文件。
//   (AGENTS.md 记过同类教训:「曾只修好一边」—— 顶栏与找歌页搜索建议分叉。)
//
// 两处仅形态不同:按钮尺寸(桌面 32px / 移动 44px 触控下限)、菜单宽度与
// 是否允许越过面板(spillRight,侧栏 240px 装不下 192px 的菜单),由 props 传入。

// m3u/m3u8 的 accept 必须同时写扩展名与 MIME。
// ★ Android 的系统文件选择器(SAF)按 MIME 过滤:`.m3u` 从下载目录来的文件
//   常被标成 application/octet-stream 或 text/plain —— 只写扩展名时手机上
//   会出现「文件全是灰的、选不了」,看起来同样像"没法导入"。
export const M3U_ACCEPT = [
  '.m3u',
  '.m3u8',
  'audio/x-mpegurl',
  'audio/mpegurl',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'text/plain',
  'application/octet-stream',
].join(',');

/**
 * 「+」按钮 + 弹出菜单 + m3u 文件选择 + 平台歌单导入弹窗。
 *
 * @param {object} props
 * @param {(section: string) => void} [props.onNavigate] 平台弹窗里「去设置登录」用
 * @param {() => void} [props.onCreateRequest] 点「新建空歌单」时调用(由页面显示内联输入框)
 * @param {(collection: {id: number}, name: string) => void} [props.onImported]
 *   m3u 歌单已建好(后台仍在逐条匹配)时调用,页面据此跳转到新歌单
 * @param {string} [props.buttonClassName] 按钮尺寸/位置样式(整段替换默认值,
 *   不要在这里再传 h-/w- 之外的冲突类 —— 本项目的 cn() 不做 Tailwind 冲突合并)
 * @param {string} [props.menuWidth] 菜单宽度类
 * @param {boolean} [props.spillRight] 允许菜单越过所属面板向右展开(侧栏用)
 */
export function PlaylistCreateMenu({
  onNavigate,
  onCreateRequest,
  onImported,
  buttonClassName = 'h-8 w-8',
  menuWidth = 'w-48',
  spillRight = false,
}) {
  const { refresh } = useCollections();
  const { offline } = useAuth();
  const feedback = useFeedback();
  const [menuOpen, setMenuOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [platformImportOpen, setPlatformImportOpen] = useState(false);
  const fileRef = useRef(null);
  const btnRef = useRef(null);

  // m3u 导入是"提交即返回 + 轮询进度"(见 hooks/useM3UImport 的说明)。
  // 完成时刷新歌单列表并提示结果。
  const importTask = useM3UImport({
    onDone: (snapshot) => {
      refresh();
      const tail = snapshot.skipped > 0 ? `,${snapshot.skipped} 首未匹配` : '';
      feedback.success(
        `导入完成：共 ${snapshot.total} 条，匹配 ${snapshot.matched} 首${tail}`,
      );
      // 完成后广播 null,让歌单页顶部隐藏进度条。
      broadcastImportProgress(null);
    },
  });

  // 把 hook 的进度变化转成广播 —— 歌单页顶部据此显示进度条。
  // 用 effect 而不是在 poll 回调里直接派发:hook 不知道 UI 要不要这个数据,
  // 让订阅方决定,职责更清楚。
  useEffect(() => {
    if (!importTask.task) return;
    // 已结束的终态也广播一次(前端可以据此显示"已完成"再自行隐藏),
    // 但紧接着 onDone 会广播 null 收尾。
    broadcastImportProgress(importTask.task);
  }, [importTask.task]);

  const onFile = async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f || offline) return;
    setImporting(true);
    try {
      const content = await f.text();
      const base = f.name.replace(/\.(m3u8?|M3U8?)$/, '');
      // 提交即返回(后端改为后台逐条匹配 + 轮询进度,见 hooks/useM3UImport)。
      const created = await importTask.start(base || '导入歌单', content);
      // 歌单已经建好了,立刻刷新列表并跳过去 —— 用户能马上看到歌单在长大。
      await refresh();
      onImported?.({ id: created.id }, created.name);
      if (created.already_running) {
        feedback.info('该账号已有一个导入正在进行，已为你接入它的进度');
      }
    } catch (err) {
      feedback.error(`导入失败:${err?.response?.data?.error || err.message || '未知错误'}`);
    } finally {
      // 轮询仍可能在跑,但"选文件"这个动作本身完成了。
      setImporting(false);
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => { if (!offline) setMenuOpen((v) => !v); }}
        disabled={offline}
        className={cn(
          'flex flex-shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-base hover:bg-secondary hover:text-foreground disabled:opacity-50',
          buttonClassName,
        )}
        title={offline ? '离线状态无法新建或导入歌单' : '新建 / 导入'}
        aria-label="新建或导入歌单"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      >
        <Plus size={16} />
      </button>

      <MenuPopover
        anchorRef={btnRef}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        width={menuWidth}
        align="start"
        spillRight={spillRight}
      >
        <MenuItem icon={Plus} label="新建空歌单" onClick={() => { setMenuOpen(false); onCreateRequest?.(); }} />
        <MenuItem
          icon={Download}
          label={importing ? '导入中…' : '导入 m3u/m3u8'}
          onClick={() => { setMenuOpen(false); fileRef.current && fileRef.current.click(); }}
          disabled={importing}
          busy={importing}
        />
        <MenuItem
          icon={Music}
          label="从平台导入歌单"
          hint="网易云 / QQ"
          onClick={() => { setMenuOpen(false); setPlatformImportOpen(true); }}
        />
      </MenuPopover>

      <input
        ref={fileRef}
        type="file"
        accept={M3U_ACCEPT}
        className="hidden"
        onChange={onFile}
        aria-hidden="true"
        tabIndex={-1}
      />

      <ImportPlaylistModal
        open={platformImportOpen}
        onClose={() => setPlatformImportOpen(false)}
        onNavigate={onNavigate}
      />
    </>
  );
}

/**
 * 内联「新建歌单」输入框(回车创建,空名失焦即收起)。
 * 桌面侧栏与移动端「更多」页共用,避免两套提交逻辑分叉。
 *
 * @param {object} props
 * @param {(collection: object, name: string) => void} [props.onCreated] 创建成功后调用
 * @param {() => void} [props.onCancel] 空名失焦时调用
 * @param {string} [props.className] 外层 form 的布局类(各页面边距不同)
 */
export function PlaylistCreateForm({ onCreated, onCancel, className = '' }) {
  const { create } = useCollections();
  const { offline } = useAuth();
  const feedback = useFeedback();
  const [name, setName] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    if (offline) return;
    const n = name.trim();
    if (!n) return;
    try {
      const c = await create(n);
      setName('');
      onCreated?.(c, n);
    } catch (err) {
      feedback.error(`新建歌单失败:${err?.response?.data?.error || err?.message || '请稍后重试'}`);
    }
  };

  return (
    <form onSubmit={submit} className={className}>
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => { if (!name.trim()) onCancel?.(); }}
        placeholder="歌单名，回车创建"
        aria-label="新歌单名称"
        enterKeyHint="done"
        // 移动端给足 44px 触控高度;桌面(lg+)保持原侧栏的 36px,外观不变。
        className="min-h-touch w-full rounded-control border border-border bg-secondary px-2 type-caption text-foreground outline-none focus:border-primary lg:min-h-9"
      />
    </form>
  );
}
