import { useState } from 'react';
import { Disc3 } from 'lucide-react';
import { coverProxyUrl } from '../services/musicdl';
import { sourceLabel } from '../utils/sourceLabels';
import { MEDIA_CARD_GRID_WIDTH, mediaCardClass } from '../ui/mediaCard';

// 搜索结果里的「歌单/专辑」区(两种类型共用一套实现)。
//
// 旧实现只有专辑一份(SearchAlbumRow),歌单搜索接入后如果照着再抄一份,
// 卡片宽度、两行标题占位、来源/曲目数排版都会各写一套 —— 两处必然慢慢分叉。
// 这里把视觉与结构收敛到一处,SearchAlbumRow / SearchPlaylistRow 只负责
// 「叫什么标题、用哪个占位图标」。
//
// ★ 2026-12 用户要求「专辑和歌单改成和单曲一样平铺」:
//   此前是横向轮播(只显示前 12 张,其余要左右滑),与下方单曲的竖向列表
//   观感割裂,82 张歌单也只能滑着看。现在改为**竖向自适应网格、全量展示**:
//   手机 2 列 / sm 3 / md 4 / lg 5,与首页「为你推荐」、曲库用的同一套栅格。
//   网格卡片宽度走 ui/mediaCard 的 MEDIA_CARD_GRID_WIDTH(w-full),
//   不能再传轮播的 MEDIA_CARD_ROW_WIDTH(固定宽度) —— 两者只能二选一,
//   本项目 cn() 不做冲突合并(见 ui/mediaCard.js)。

const CARD_CLASS = mediaCardClass(MEDIA_CARD_GRID_WIDTH);

const GRID_CLASS = 'grid grid-cols-2 gap-x-2 gap-y-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5';

const CollectionCover = ({ collection, Icon }) => {
  const [failed, setFailed] = useState(false);
  const cover = failed ? '' : coverProxyUrl(collection);

  return (
    <div className="aspect-square overflow-hidden rounded-md bg-secondary">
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
          <Icon size={28} />
        </div>
      )}
    </div>
  );
};

const CollectionCard = ({ collection, onOpen, Icon, itemLabel }) => (
  <button
    type="button"
    onClick={() => onOpen(collection)}
    className={CARD_CLASS}
    title={`打开${itemLabel}「${collection.name}」`}
  >
    <CollectionCover collection={collection} Icon={Icon} />
    {/* ★ 标题固定占 2 行高度（2026-11，治「卡片高低不齐」）：
        单行标题的卡片比两行的矮 16px，同一排参差不齐。同 HomeRecommendations。 */}
    <p className="mt-1.5 line-clamp-2 min-h-[2lh] type-caption font-semibold leading-snug text-foreground">
      {collection.name}
    </p>
    <p className="mt-0.5 truncate type-micro text-muted-foreground">
      {collection.creator || '未知艺人'}
    </p>
    {/* ★ 曲目数这一行同样必须永远占位：用 `truncate` 的 span 撑,缺失时留 &nbsp;，
        否则整卡少一行。 */}
    <p className="mt-0.5 flex items-center justify-between gap-1 type-micro text-muted-foreground">
      <span className="truncate">{sourceLabel(collection.source)}</span>
      <span className="flex-none nums">
        {collection.track_count > 0 ? `${collection.track_count} 首` : ' '}
      </span>
    </p>
  </button>
);

/**
 * @param {object} props
 * @param {Array} props.items 歌单或专辑(RemoteCollection)
 * @param {(collection:object)=>void} props.onOpen
 * @param {string} props.title 区块标题
 * @param {string} props.sectionId 用于 aria-labelledby 的稳定 id
 * @param {React.ComponentType} [props.Icon] 无封面时的占位图标
 * @param {string} [props.itemLabel] 卡片 title 里的名词(专辑/歌单)
 */
export function SearchCollectionRow({
  items = [], onOpen, title, sectionId, Icon = Disc3, itemLabel = '专辑',
}) {
  if (!items.length) return null;

  const cards = items.map((item) => (
    <CollectionCard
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
      <div className={GRID_CLASS}>{cards}</div>
    </section>
  );
}

export default SearchCollectionRow;
