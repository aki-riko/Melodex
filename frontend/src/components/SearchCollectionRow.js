import { useState } from 'react';
import { Disc3 } from 'lucide-react';
import { coverProxyUrl } from '../services/musicdl';
import { sourceLabel } from '../utils/sourceLabels';
import { MEDIA_CARD_ROW_WIDTH, mediaCardClass } from '../ui/mediaCard';

// 搜索结果顶部的「歌单/专辑」横滑卡片区(两种类型共用一套实现)。
//
// 旧实现只有专辑一份(SearchAlbumRow),歌单搜索接入后如果照着再抄一份,
// 卡片宽度、两行标题占位、来源/曲目数排版都会各写一套 —— 两处必然慢慢分叉。
// 这里把视觉与结构收敛到一处,SearchAlbumRow / SearchPlaylistRow 只负责
// 「叫什么标题、用哪个占位图标」。
//
// 宽度统一走 ui/mediaCard.js(手机 136px、桌面 160px),禁止手写。

const MAX_VISIBLE_COLLECTIONS = 12;

const CARD_CLASS = mediaCardClass(MEDIA_CARD_ROW_WIDTH);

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
 * @param {React.ComponentType} [props.ScrollRow] 由调用方注入以复用 ui/ScrollRow
 * @param {string} props.title 区块标题
 * @param {string} props.sectionId 用于 aria-labelledby 的稳定 id
 * @param {React.ComponentType} [props.Icon] 无封面时的占位图标
 * @param {string} [props.itemLabel] 卡片 title 里的名词(专辑/歌单)
 */
export function SearchCollectionRow({
  items = [], onOpen, ScrollRow, title, sectionId, Icon = Disc3, itemLabel = '专辑',
}) {
  if (!items.length) return null;
  const visible = items.slice(0, MAX_VISIBLE_COLLECTIONS);

  const cards = visible.map((item) => (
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
          共 {items.length} 张{visible.length < items.length ? ` · 显示前 ${visible.length}` : ''}
        </span>
      </div>
      {ScrollRow ? <ScrollRow label={title}>{cards}</ScrollRow> : (
        <div className="flex gap-2">{cards}</div>
      )}
    </section>
  );
}

export default SearchCollectionRow;
