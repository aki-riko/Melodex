// 状态栏/导航栏必须跟着**页面实际主题**走,而不是系统深浅。
//
// ## 为什么要有这条门禁
//
// 用户报"顶上一条黑边"。真机截图采样:页面底色 #F3F3F3,状态栏区域却是 #303030
// (= #F3F3F3 上叠 80% 黑)。
//
// 机制(读 Capacitor 源码得出,不是推测):
//   · `SystemBars.java` 的 `getStyleForTheme()` 读 `configuration.uiMode`(系统深浅),
//     不读 Web 页面主题;浅色内容 + 白色图标时,系统补一层黑色对比度 scrim。
//   · Web 页面跟的是用户在 App 里选的模式(可能"系统深色 + App 浅色")。
//   两者不一致 → 黑边。
//
// 修法:native 侧新增 `setBarAppearance({dark})`,前端每次解析出主题后调用。
// 这条测试锁住四处接线,任何一处断了都会静默退回"跟系统",黑边复现。
//
// 运行: node scripts/nativeBarTheme.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTheme } from '../src/theme/themes.js';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(here, '..');
const repoRoot = resolve(frontendRoot, '..');

const themeContext = readFileSync(join(frontendRoot, 'src/theme/ThemeContext.jsx'), 'utf8');
const plugin = readFileSync(
  join(repoRoot, 'android/app/src/main/java/life/nineli/melodex/SystemThemePlugin.kt'),
  'utf8',
);
const mainActivity = readFileSync(
  join(repoRoot, 'android/app/src/main/java/life/nineli/melodex/MainActivity.kt'),
  'utf8',
);

const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

// ---------- 1. 前端必须在解析结果变化时调用原生 ----------

check(
  /SystemTheme\.setBarAppearance\?\.\(\s*\{\s*dark:/.test(themeContext),
  'ThemeContext 没有调用 SystemTheme.setBarAppearance({ dark }) —— 状态栏会退回跟系统深浅',
);
check(
  /SystemTheme\.setBarAppearance\?\.\(\{\s*dark:\s*resolvedId\s*===\s*'fluent-dark'\s*\}\)/.test(themeContext),
  'setBarAppearance 的 dark 必须由 resolvedId(页面实际主题)派生,不能用 prefersDark/系统值',
);
check(
  /\},\s*\[resolvedId\]\);/.test(themeContext),
  'setBarAppearance 的 effect 依赖必须是 [resolvedId],否则切主题后状态栏不更新',
);

// ---------- 2. 原生必须实现 setBarAppearance,并同时管图标与底色 ----------

check(
  /@PluginMethod\s+fun setBarAppearance\(call: PluginCall\)/.test(plugin),
  'SystemThemePlugin 缺少 setBarAppearance 方法',
);
check(
  /isAppearanceLightStatusBars\s*=\s*!dark/.test(plugin),
  '状态栏图标明暗必须由 dark 取反(深色页面→浅色图标)',
);
check(
  /isAppearanceLightNavigationBars\s*=\s*!dark/.test(plugin),
  '导航栏图标明暗必须与状态栏一致,否则底部会出现另一条对比条',
);
check(
  /WindowCompat\.getInsetsController\(/.test(plugin),
  '必须用 WindowCompat.getInsetsController —— 直接写 windowLightStatusBar 在 API 35+ 无效',
);

// ---------- 3. 底色必须与前端主题的底色一致 ----------

const lightColor = getTheme('fluent-light').metaColor.toUpperCase();
const darkColor = getTheme('fluent-dark').metaColor.toUpperCase();
check(
  plugin.includes(`0xFF${lightColor.slice(1)}`),
  `Kotlin 侧浅色底 ${lightColor} 与 themes.js 的 fluent-light metaColor 不一致`,
);
check(
  plugin.includes(`0xFF${darkColor.slice(1)}`),
  `Kotlin 侧深色底 ${darkColor} 与 themes.js 的 fluent-dark metaColor 不一致`,
);

// ---------- 4. 冷启动与系统切换后都要按页面主题重设 ----------

check(
  /applyStoredBarAppearance\(\)/.test(mainActivity),
  'MainActivity 没有在 onCreate 时应用上次的页面主题(远端页面加载前会闪黑边)',
);
const onCreateIdx = mainActivity.indexOf('applyStoredBarAppearance()');
const superCreateIdx = mainActivity.indexOf('super.onCreate(savedInstanceState)');
check(
  superCreateIdx >= 0 && onCreateIdx > superCreateIdx,
  'applyStoredBarAppearance 必须在 super.onCreate 之后调用',
);
const configIdx = mainActivity.indexOf('override fun onConfigurationChanged');
const configSuperIdx = mainActivity.indexOf('super.onConfigurationChanged(newConfig)');
const configApplyIdx = mainActivity.indexOf('applyStoredBarAppearance()', configIdx);
check(
  configIdx >= 0 && configApplyIdx > configSuperIdx,
  'onConfigurationChanged 里必须在 super 之后重设 —— super 会转发给 SystemBars,它按系统深浅覆盖我们',
);

// ---------- 5. 反向断言:不得把状态栏写死成某一档 ----------

check(
  !/isAppearanceLightStatusBars\s*=\s*(true|false)\b(?!\s*!)/.test(plugin),
  'setBarAppearance 不得把图标明暗写死,必须跟随 dark 参数',
);

// ---------- 结果 ----------

if (failures.length > 0) {
  console.error(`原生状态栏主题门禁未通过,共 ${failures.length} 项:\n`);
  console.error(failures.map((f) => `  · ${f}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    '原生状态栏门禁通过:前端按 resolvedId 调 setBarAppearance,原生同步图标明暗与底色,' +
    '冷启动/系统切换都不会退回"跟系统"。',
  );
}
