import { Disc3 } from 'lucide-react';
import { SearchCollectionRow } from './SearchCollectionRow';

// 搜索结果顶部的专辑区。视觉与结构见 SearchCollectionRow（歌单/专辑共用一份）。
export default function SearchAlbumRow({ albums = [], onOpen, ScrollRow }) {
  return (
    <SearchCollectionRow
      items={albums}
      onOpen={onOpen}
      ScrollRow={ScrollRow}
      title="匹配到的专辑"
      sectionId="search-albums"
      Icon={Disc3}
      itemLabel="专辑"
    />
  );
}
