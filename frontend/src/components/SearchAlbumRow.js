import { Disc3 } from 'lucide-react';
import { SearchCollectionRow } from './SearchCollectionRow';

// 搜索结果里的专辑区。视觉与结构见 SearchCollectionRow(歌单/专辑共用一份),
// 2026-12 起为单列行、全量展示(与歌曲行同一套视觉语言,不再横向轮播只显示前 12 张)。
export default function SearchAlbumRow({ albums = [], onOpen }) {
  return (
    <SearchCollectionRow
      items={albums}
      onOpen={onOpen}
      title="匹配到的专辑"
      sectionId="search-albums"
      Icon={Disc3}
      itemLabel="专辑"
    />
  );
}
