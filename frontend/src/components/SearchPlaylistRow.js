import { ListMusic } from 'lucide-react';
import { SearchCollectionRow } from './SearchCollectionRow';

// 搜索结果里的歌单区。视觉与结构见 SearchCollectionRow(歌单/专辑共用一份),
// 2026-12 起为单列行、全量展示(与歌曲行同一套视觉语言,不再横向轮播只显示前 12 张)。
//
// 数据来自 /api/v1/search?type=playlist(后端 five 源: 网易/QQ/酷狗/酷我/咪咕),
// 点击卡片进入 RemoteCollectionDetail(kind="playlist"),与推荐歌单详情是同一个组件。
export default function SearchPlaylistRow({ playlists = [], onOpen }) {
  return (
    <SearchCollectionRow
      items={playlists}
      onOpen={onOpen}
      title="匹配到的歌单"
      sectionId="search-playlists"
      Icon={ListMusic}
      itemLabel="歌单"
    />
  );
}
