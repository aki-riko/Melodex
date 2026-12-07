import { useState, useEffect, useCallback } from 'react';
import { Check, ChevronRight, Download, Music, RefreshCw, LogIn, User } from 'lucide-react';
import { useCollections } from '../contexts/CollectionsContext';
import { useAuth } from '../contexts/AuthContext';
import { useFeedback } from '../contexts/FeedbackContext';
import { useScopedBulkState } from '../hooks/useScopedBulkState';
import { getUserPlaylists, searchPlatformUsers, coverProxyUrl } from '../services/musicdl';
import {
  runServerDownloadBatch,
  SERVER_DOWNLOAD_BULK_IDLE,
  serverDownloadBatchProcessed,
  serverDownloadBatchSummary,
} from '../services/serverDownloadBatch';
import { importPlaylist, getCollectionSongs } from '../services/collections';
import Dialog from '../ui/Dialog';

// 自动下载进度状态挂在模块级全局 store(useScopedBulkState),
// 不随弹窗关闭丢失,且 runForKey 自带同 key 去重锁(防同歌单重复下载并发)。
const DL_IDLE = { ...SERVER_DOWNLOAD_BULK_IDLE, text: '' };

const downloadTaskKey = (userId, source, playlistId) => (
  `user:${userId || 0}:${source || 'unknown'}:${playlistId ?? ''}`
);

const normalizedPlaylistName = (name) => (name || '').trim().toLocaleLowerCase();

// 昵称不会包含 / ? #;带这些字符的输入按「主页链接」交给后端规范化,
// 其余纯文字(如「伤心的律师」)按昵称搜索用户。
const looksLikeUserLink = (value) => /^(?:https?:\/\/|www\.)/i.test(value) || /[/?#]/.test(value);

const findSameNameMergeTarget = (collections, playlistName) => {
  const name = normalizedPlaylistName(playlistName);
  if (!name) return null;
  return (collections || []).find((collection) => (
    collection?.kind !== 'imported' && normalizedPlaylistName(collection?.name) === name
  )) || null;
};

const downloadProgressText = (state) => {
  if (!state || state.phase === 'idle') return '';
  if (state.text) return state.text;
  if (state.phase === 'running') return `下载到服务器 ${serverDownloadBatchProcessed(state)}/${state.total}`;
  if (state.phase === 'done' && !state.done && state.skipped) return `无需重复下载，已跳过 ${state.skipped} 首`;
  if (state.phase === 'done') return `下载完成：${serverDownloadBatchSummary(state)}`;
  if (state.authChanged) return serverDownloadBatchSummary(state);
  if (state.phase === 'fail') return state.statusError
    ? '读取已下载状态失败，可在歌单页重试'
    : `下载完成：${serverDownloadBatchSummary(state)}`;
  return '';
};

// 从已登录平台(网易云/QQ/酷狗/汽水)导入个人歌单(引用型:只存引用,打开实时拉曲)。
// open=false 时不渲染;onNavigate 用于「去登录」跳到设置页;成功后 refresh 侧栏。
export default function ImportPlaylistModal({ open, onClose, onNavigate }) {
  const { collections, refresh } = useCollections();
  const { user, offline } = useAuth();
  const feedback = useFeedback();
  const [loading, setLoading] = useState(false);
  const [tabs, setTabs] = useState([]); // [{source, source_name, playlists, error}]
  const [active, setActive] = useState(''); // 当前选中源
  const [importingId, setImportingId] = useState(null); // 正在导入的平台歌单 key
  const [doneIds, setDoneIds] = useState({}); // 已导入的平台歌单 key → true
  const [mergePrompt, setMergePrompt] = useState(null); // { playlist, source, target, taskKey }
  const [uidInput, setUidInput] = useState(''); // 「查看他人歌单」输入框:用户 ID、昵称或主页链接
  const [viewing, setViewing] = useState(null); // { source, uid } | null,非空表示正在看别人的歌单
  const [userCandidates, setUserCandidates] = useState([]); // 昵称搜索到的用户候选
  const [searchingUser, setSearchingUser] = useState(false);
  const downloadTasks = useScopedBulkState(DL_IDLE, 'playlist-import-dl');

  // uid 非空 = 查看指定用户公开歌单(后端按 source 限制为网易/QQ);
  // 为空 = 查看当前登录账号自己的歌单。
  const load = useCallback(async ({ uid = '', sources = [] } = {}) => {
    setLoading(true);
    try {
      const data = await getUserPlaylists(sources, { uid });
      const list = Array.isArray(data?.tabs) ? data.tabs : [];
      setTabs(list);
      setActive((prev) => (list.some((t) => t.source === prev) ? prev : (list[0]?.source || '')));
      // 后端回显规范化后的数字 uid(输入可能是主页链接)。
      setViewing(uid ? { source: sources[0] || list[0]?.source || '', uid: String(data?.uid || uid) } : null);
      return list;
    } catch (err) {
      feedback.error('加载平台歌单失败:' + (err?.response?.data?.error || err.message || '未知错误'));
      // ★ 查看他人失败(400/网络)时**不能清空已有列表**:清空会让输入框一起消失,
      // 用户没法纠正刚才的输入(真实事故:填了昵称 → 400 → 弹窗变成空白)。
      // 只有「我的歌单」本身加载失败才清空。
      if (!uid) {
        setTabs([]);
        setViewing(null);
      }
      return [];
    } finally {
      setLoading(false);
    }
  }, [feedback]);

  useEffect(() => {
    if (open) {
      setDoneIds({});
      setMergePrompt(null);
      setUidInput('');
      setUserCandidates([]);
      load();
    }
  }, [open, load]);

  if (!open) return null;

  const close = () => { onClose?.(); };

  const activeTab = tabs.find((t) => t.source === active);

  const reload = () => load(viewing ? { uid: viewing.uid, sources: [viewing.source] } : {});

  // 看他人歌单:纯数字/主页链接直接查;其他输入按昵称搜用户
  // (网易支持,QQ 会返回「不支持按昵称搜索」的明确提示)。
  const viewUser = async () => {
    const raw = uidInput.trim();
    if (offline || loading || searchingUser || !raw || !active) return;
    setMergePrompt(null);
    setUserCandidates([]);
    if (/^\d+$/.test(raw) || looksLikeUserLink(raw)) {
      setDoneIds({});
      await load({ uid: raw, sources: [active] });
      return;
    }
    setSearchingUser(true);
    try {
      const users = await searchPlatformUsers(active, raw);
      if (users.length === 0) {
        feedback.info('没有找到这个昵称的用户,请换个昵称,或填数字用户 ID / 主页链接');
        return;
      }
      setUserCandidates(users);
    } catch (err) {
      feedback.error('搜索用户失败:' + (err?.response?.data?.error || err.message || '未知错误'));
    } finally {
      setSearchingUser(false);
    }
  };

  const viewCandidate = async (candidate) => {
    if (loading || !candidate?.user_id) return;
    setUidInput(String(candidate.user_id));
    setUserCandidates([]);
    setDoneIds({});
    setMergePrompt(null);
    await load({ uid: String(candidate.user_id), sources: [active] });
  };

  const backToMine = () => {
    if (loading) return;
    setUidInput('');
    setUserCandidates([]);
    setDoneIds({});
    setMergePrompt(null);
    load();
  };

  // 导入成功后,后台把整单曲目逐首下载到服务器(实时从平台拉曲 → 逐首 saveToServer)。
  // 串行下载当前歌单,失败不打断(用户仍可在歌单页手动重试);进度文案挂在歌单卡片上。
  const autoDownloadAll = (taskKey, collectionId) => {
    if (offline || !taskKey || collectionId == null) return;
    void downloadTasks.runForKey(taskKey, { ...DL_IDLE, phase: 'loading', text: '拉取曲目…' }, async (update) => {
      try {
        const data = await getCollectionSongs(collectionId);
        const list = Array.isArray(data) ? data : (data?.songs || []);
        const total = list.length;
        if (total === 0) {
          update({ ...DL_IDLE, phase: 'done', text: '无可下载曲目' });
          return;
        }
        await runServerDownloadBatch(list, {
          expectedUserId: user?.id,
          onProgress: (progress) => update({ ...progress, text: '' }),
        });
      } catch (err) {
        // 导入本身成功了,只是"整单自动下载"这一步失败 —— 要给用户可见提示,
        // 否则会以为歌已经存进服务器了(实际只有歌单记录)。
        console.warn('导入歌单自动下载失败', err);
        update({ ...DL_IDLE, phase: 'fail', text: '自动下载失败，可在歌单页手动下载' });
        feedback.warning('歌单已导入，但自动下载失败，可在歌单页手动下载');
      }
    });
  };

  const performImport = async (playlist, { source = active, mergeInto = null } = {}) => {
    const taskKey = downloadTaskKey(user?.id, source, playlist.id);
    if (offline || importingId) return;
    setImportingId(taskKey);
    try {
      const r = await importPlaylist({ ...playlist, source }, { mergeIntoId: mergeInto?.id });
      setDoneIds((m) => ({ ...m, [taskKey]: r?.merged ? 'merged' : 'imported' }));
      if (r?.merged) {
        feedback.success(`已合并到「${r.name || mergeInto?.name || playlist.name}」，新增 ${r.added ?? 0}/${r.total ?? 0} 首，开始下载到服务器`);
      } else if (r?.duplicate) {
        feedback.info(`「${r.name || playlist.name}」已导入过，继续下载到服务器`);
      } else {
        feedback.success(`已导入「${r?.name || playlist.name}」，开始下载到服务器`);
      }
      await refresh();
      // 后台整单下载到服务器(不 await,不阻塞弹窗交互)。
      if (r?.id != null) autoDownloadAll(taskKey, r.id);
    } catch (err) {
      feedback.error('导入失败:' + (err?.response?.data?.error || err.message || '未知错误'));
    } finally {
      setImportingId(null);
    }
  };

  const doImport = async (playlist) => {
    const source = active;
    const taskKey = downloadTaskKey(user?.id, source, playlist.id);
    if (offline || importingId) return;
    const target = findSameNameMergeTarget(collections, playlist.name);
    if (target) {
      setMergePrompt({ playlist, source, target, taskKey });
      return;
    }
    await performImport(playlist, { source });
  };

  const goLogin = () => { close(); onNavigate?.('Settings'); };

  return (
    <Dialog
      open={open}
      onClose={close}
      size="lg"
      panelClassName="flex max-h-[82dvh] flex-col"
      className="overflow-hidden"
    >
      <div className="-mt-2 mb-3 flex items-start justify-between gap-2">
        <p className="type-micro text-muted-foreground">
          导入你在已登录平台创建/收藏的歌单,导入后自动把曲目下载到服务器,也可在线播放。
          也可以填他人的用户 ID、昵称或主页链接,查看并导入 TA 公开的歌单。
        </p>
        <div className="flex flex-shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={reload}
            disabled={loading}
            className="flex flex-shrink-0 h-9 w-9 items-center justify-center rounded-control text-muted-foreground transition-colors duration-base hover:bg-secondary hover:text-foreground disabled:opacity-50"
            aria-label="刷新歌单列表"
            title="刷新"
          >
            <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

        {/* 源分栏 */}
        {tabs.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-1">
            {tabs.map((t) => (
              <button key={t.source} onClick={() => setActive(t.source)}
                className={`px-3 py-1.5 rounded-control text-sm transition-colors ${
                  active === t.source ? 'bg-primary text-primary-foreground' : 'bg-secondary text-muted-foreground hover:text-foreground'
                }`}>
                {t.source_name || t.source}
                {t.playlists?.length > 0 && <span className="ml-1 opacity-70">{t.playlists.length}</span>}
              </button>
            ))}
          </div>
        )}

        {/* 查看他人歌单:只在当前选中的平台上按数字用户 ID 查询(两平台编号不通用) */}
        {activeTab && (
          <form
            onSubmit={(event) => { event.preventDefault(); void viewUser(); }}
            className="mb-3 flex items-center gap-2"
          >
            <input
              value={uidInput}
              onChange={(e) => setUidInput(e.target.value)}
              placeholder={`查看他人的${activeTab.source_name || activeTab.source}歌单:填昵称、用户 ID 或主页链接`}
              aria-label="查看他人歌单的昵称、用户 ID 或主页链接"
              className="h-9 min-w-0 flex-grow rounded-control border border-border surface-control px-3 text-sm outline-none focus:border-primary"
            />
            <button
              type="submit"
              disabled={offline || loading || searchingUser || !uidInput.trim()}
              className="h-9 flex-shrink-0 rounded-control border border-primary bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {searchingUser ? '搜索中…' : '查看'}
            </button>
          </form>
        )}

        {userCandidates.length > 0 && (
          <div className="mb-3 overflow-hidden rounded-md border border-border">
            <p className="px-3 pt-2 text-xs text-muted-foreground">
              找到 {userCandidates.length} 个用户,选择后查看 TA 的歌单:
            </p>
            <div className="mt-1 max-h-44 overflow-y-auto app-scroll">
              {userCandidates.map((candidate) => (
                <button
                  key={candidate.user_id}
                  type="button"
                  onClick={() => void viewCandidate(candidate)}
                  disabled={loading}
                  className="flex w-full flex-shrink-0 items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-secondary disabled:opacity-50"
                >
                  <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-secondary">
                    {candidate.avatar
                      ? <img src={coverProxyUrl({ cover: candidate.avatar, source: active })}
                          alt="" loading="lazy" className="h-full w-full object-cover"
                          onError={(e) => { e.target.style.display = 'none'; }} />
                      : <User size={14} className="text-muted-foreground" />}
                  </span>
                  <span className="min-w-0 flex-grow">
                    <span className="block truncate text-sm text-foreground">{candidate.nickname || '未命名用户'}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      ID {candidate.user_id}{candidate.playlist_count > 0 ? ` · ${candidate.playlist_count} 个歌单` : ''}
                    </span>
                  </span>
                  <ChevronRight size={16} className="flex-shrink-0 text-muted-foreground" />
                </button>
              ))}
            </div>
          </div>
        )}

        {viewing && (
          <div className="mb-3 flex items-center justify-between gap-2 rounded-md border border-primary/40 bg-primary/10 px-3 py-2">
            <p className="min-w-0 truncate text-xs text-foreground">
              正在查看用户 {viewing.uid} 的{activeTab?.source_name || viewing.source}公开歌单
            </p>
            <button
              type="button"
              onClick={backToMine}
              disabled={loading}
              className="flex-shrink-0 rounded-control px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10 disabled:opacity-50"
            >
              返回我的歌单
            </button>
          </div>
        )}

        {mergePrompt && (
          <div className="mx-4 mt-3 rounded-md border border-primary/40 bg-primary/10 p-3 text-sm">
            <p className="font-medium text-foreground">已存在同名歌单「{mergePrompt.target.name}」</p>
            <p className="mt-1 text-xs text-muted-foreground">
              要把「{mergePrompt.playlist.name}」的曲目合并进去吗？选择新建会保留一个独立的平台引用歌单。
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                onClick={() => {
                  const prompt = mergePrompt;
                  setMergePrompt(null);
                  performImport(prompt.playlist, { source: prompt.source, mergeInto: prompt.target });
                }}
                disabled={offline || Boolean(importingId)}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
              >
                合并
              </button>
              <button
                onClick={() => {
                  const prompt = mergePrompt;
                  setMergePrompt(null);
                  performImport(prompt.playlist, { source: prompt.source });
                }}
                disabled={offline || Boolean(importingId)}
                className="rounded-md bg-secondary px-3 py-1.5 text-xs font-medium text-foreground disabled:opacity-50"
              >
                新建
              </button>
              <button
                onClick={() => setMergePrompt(null)}
                disabled={Boolean(importingId)}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50"
              >
                取消
              </button>
            </div>
          </div>
        )}

        <div className="overflow-y-auto app-scroll flex-grow px-4 py-3">
          {loading && <p className="text-sm text-muted-foreground py-6 text-center">加载中…</p>}

          {!loading && tabs.length === 0 && (
            <p className="text-sm text-muted-foreground py-6 text-center">暂无可导入的平台,请先在设置里登录网易云/QQ 等平台。</p>
          )}

          {!loading && activeTab && activeTab.error && (
            viewing ? (
              <div className="py-8 flex flex-col items-center gap-3 text-center">
                <p className="text-sm text-muted-foreground">{activeTab.error}</p>
                <p className="text-xs text-muted-foreground">请确认用户 ID 正确,且对方公开了歌单。</p>
                <button onClick={backToMine} className="rounded-control border border-border bg-secondary px-4 py-2 text-sm font-medium text-foreground hover:bg-secondary/80">
                  返回我的歌单
                </button>
              </div>
            ) : (
              <div className="py-8 flex flex-col items-center gap-3 text-center">
                <p className="text-sm text-muted-foreground">该平台暂无个人歌单,或未登录。</p>
                <button onClick={goLogin} className="flex items-center gap-1.5 px-4 py-2 rounded-md bg-primary text-primary-foreground text-sm font-medium">
                  <LogIn size={16} />去设置登录
                </button>
              </div>
            )
          )}

          {!loading && activeTab && !activeTab.error && activeTab.playlists?.length === 0 && (
            <p className="text-sm text-muted-foreground py-6 text-center">
              {viewing ? '该用户没有公开歌单。' : '该平台下没有歌单。'}
            </p>
          )}

          {!loading && activeTab && !activeTab.error && activeTab.playlists?.map((pl) => {
            const taskKey = downloadTaskKey(user?.id, activeTab.source, pl.id);
            const dlState = downloadTasks.getState(taskKey);
            const dlText = downloadProgressText(dlState);
            const downloading = dlState.phase === 'loading' || dlState.phase === 'running';
            const doneStatus = doneIds[taskKey] || (dlState.phase === 'done' ? 'imported' : '');
            const done = Boolean(doneStatus);
            const waitingMerge = mergePrompt?.taskKey === taskKey;
            const busy = importingId === taskKey;
            const buttonLabel = doneStatus === 'merged' ? '已合并' : done ? '已导入' : waitingMerge ? '待确认' : busy ? '导入中' : downloading ? '下载中' : '导入';
            return (
              <div key={pl.id} className="flex items-center gap-3 py-2 border-b border-border/50 last:border-0">
                <div className="w-11 h-11 rounded-control bg-secondary flex-shrink-0 overflow-hidden flex items-center justify-center">
                  {pl.cover
                    ? <img src={coverProxyUrl({ cover: pl.cover, source: active })} alt="" loading="lazy" className="w-full h-full object-cover"
                        onError={(e) => { e.target.style.display = 'none'; }} />
                    : <Music size={18} className="text-muted-foreground" />}
                </div>
                <div className="min-w-0 flex-grow">
                  <p className="text-sm truncate">{pl.name}</p>
                  <p className="text-xs text-muted-foreground truncate">
                    {pl.track_count > 0 ? `${pl.track_count} 首` : ''}{pl.creator ? `${pl.track_count > 0 ? ' · ' : ''}${pl.creator}` : ''}
                  </p>
                  {dlText && <p className="text-xs text-primary truncate mt-0.5">{dlText}</p>}
                </div>
                <button onClick={() => doImport(pl)} disabled={offline || waitingMerge || busy || downloading || done}
                  className={`flex items-center gap-1 px-3 py-1.5 rounded-md text-sm font-medium flex-shrink-0 transition-colors ${
                    done ? 'bg-primary/10 text-primary' : 'bg-primary text-primary-foreground disabled:opacity-50'
                  }`}>
                  {done ? <Check size={16} /> : <Download size={16} className={(busy || downloading || waitingMerge) ? 'animate-pulse' : ''} />}
                  {buttonLabel}
                </button>
              </div>
            );
          })}
        </div>
    </Dialog>
  );
}
