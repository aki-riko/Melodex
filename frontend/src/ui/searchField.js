// 搜索框外观的唯一来源 —— 顶栏与找歌页共用。
//
// ★ 为什么要有这个文件(2026-12,用户报「现在的搜索框乱七八糟的」):
//   同一个应用里当时有两副长相的搜索框:
//     · 顶栏(TopBar)：`rounded-control` + `bg-secondary` 灰底、**无边框**、type-body；
//     · 找歌页(Download)：走 ui/Input 的「卡片」样式 —— 白底 + 边框 + rounded-md + text-sm。
//   找歌页上这两个框同时存在(顶栏一个、页面一个),并排看就是"两个控件各长各的"。
//   用户看到的是搜索框,并不会先分辨"这是两个组件"。
//
// ★ 为什么不给 Download 继续用 <Input> + 覆盖类:
//   项目的 cn() 只拼接字符串、**不做 Tailwind 冲突合并**,后写的 bg-*/border-* 能不能
//   压过先写的取决于生成 CSS 的先后顺序,不是 className 的书写顺序(见 AGENTS.md
//   「本项目的 cn() 不做 Tailwind 冲突合并」)。所以这里只提供**完整的一串类**,
//   调用方直接用在原生 <input> 上,不要再追加 bg-/border-/rounded- 覆盖。
//
// ★ 图标与左内边距成对:ICON 的 left-3(12px)+ 图标宽 ≈ 30px,INPUT 的 pl-9(36px)
//   给它留位。改一处必须同时改另一处,否则文字会与放大镜叠在一起。

export const SEARCH_FIELD_INPUT_CLASS =
  'min-h-touch w-full rounded-control bg-secondary py-2 pl-9 pr-3 type-body text-foreground '
  + 'outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-primary';

export const SEARCH_FIELD_ICON_CLASS =
  'pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground';
