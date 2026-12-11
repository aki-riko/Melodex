import { useState } from 'react';
import { ChevronRight, Disc3 } from 'lucide-react';
import { coverProxyUrl } from '../services/musicdl';
import { sourceLabel } from '../utils/sourceLabels';

// 搜索结果里的「歌单/专辑」区(两种类型共用一套实现)。
//
// 旧实现只有专辑一份(SearchAlbumRow),歌单搜索接入后如果照着再抄一份,
// 卡片宽度、两行标题占位、来源/曲目数排版都会各写一套 —— 两处必然慢慢分叉。
// 这里把视觉与结构收敛到一处,SearchAlbumRow / SearchPlaylistRow 只负责
// 「叫什么标题、用哪个占位图标」。
//
// ★ 2026-12 用户要求「专辑和歌单改成和单曲一样平铺」,口径确认为
//   **单列行**(与歌曲行同一套视觉语言),所以这里不再是卡片:
//   · 40×40 封面 + 标题/创建者 + 来源 · 曲目数 + 右箭头,一行一条;
//   · 全量展示(旧轮播只显示前 12 张,还要左右滑);
//   · 列表容器用 `space-y-0.5`:与歌曲列表同一套入场动画/屏外跳过渲染,
//     82 条的歌单格也不再同屏铺 82 张封面。
//   卡片时代的 ui/mediaCard 宽度不再适用;以后要改回卡片再按那里的说明接。

const ROW_CLASS =
  'grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-md px-1 py-1.5 lg:px-3 '
  + 'text-left transition-colors duration-base ease-standard hover:bg-secondary/60 '
  + 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[hsl(var(--ring))]';

const CollectionCover = ({ collection, Icon }) => {
  const [failed, setFailed] = useState(false);
  const cover = failed ? '' : coverProxyUrl(collection);

  return (
    <span className="flex h-10 w-10 flex-shrink-0 items-center justify-center overflow-hidden rounded-control bg-secondary">
      {cover ? (
        <img
          src={cover}
          alt=""
          loading="lazy"
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <Icon size={18} className="text-muted-foreground" aria-hidden="true" />
      )}
    </span>
  );
};

const CollectionRow = ({ collection, onOpen, Icon, itemLabel }) => {
  const name = collection.name || `未知${itemLabel}`;
  const trackCount = Number(collection.track_count) > 0 ? `${collection.track_count} 首` : '';
  return (
    <button
      type="button"
      onClick={() => onOpen(collection)}
      className={ROW_CLASS}
      title={`打开${itemLabel}「${name}」`}
      aria-label={`打开${itemLabel}「${name}」`}
    >
      <span className="flex min-w-0 items-center gap-3">
        <CollectionCover collection={collection} Icon={Icon} />
        <span className="min-w-0 flex-1">
          <span className="block truncate type-body font-medium text-foreground">{name}</span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 type-caption text-muted-foreground">
            <span className="max-w-[10rem] truncate">{collection.creator || '未知艺人'}</span>
            <span className="flex-none type-micro text-muted-foreground/80">
              {sourceLabel(collection.source)}
            </span>
          </span>
        </span>
      </span>
      <span className="flex items-center gap-2 text-muted-foreground">
        {trackCount && <span className="hidden type-caption nums sm:inline">{trackCount}</span>}
        <ChevronRight size={16} aria-hidden="true" />
      </span>
    </button>
  );
};

/**
 * @param {object} props
 * @param {Array} props.items 歌单或专辑(RemoteCollection)
 * @param {(collection:object)=>void} props.onOpen
 * @param {string} props.title 区块标题
 * @param {string} props.sectionId 用于 aria-labelledby 的稳定 id
 * @param {React.ComponentType} [props.Icon] 无封面时的占位图标
 * @param {string} [props.itemLabel] 行 title 里的名词(专辑/歌单)
 */
export function SearchCollectionRow({
  items = [], onOpen, title, sectionId, Icon = Disc3, itemLabel = '专辑',
}) {
  if (!items.length) return null;

  const rows = items.map((item) => (
    <CollectionRow
      key={`${item.source}-${item.id}`}
      collection={item}
      onOpen={onOpen}
      Icon={Icon}
      itemLabel={itemLabel}
    />
  ));

  return (
    <section aria-labelledby={`${sectionId}-title`}>
      <div className="mb-2 flex items-end justify-between gap-3">
        <h2 id={`${sectionId}-title`} className="type-section text-foreground">
          {title}
        </h2>
        <span className="type-micro text-muted-foreground nums">
          共 {items.length} 张
        </span>
      </div>
      <div className="space-y-0.5">{rows}</div>
    </section>
  );
}

export default SearchCollectionRow;
