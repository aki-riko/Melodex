package life.nineli.melodex

import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import androidx.core.view.WindowCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * 系统深浅色桥。
 *
 * 为什么要这个插件(而不是直接用 CSS 的 prefers-color-scheme):
 * 真机实测,在本项目的形态下(WebView + server.url 加载远端站点)
 * `matchMedia('(prefers-color-scheme: dark)')` **报告的与系统实际不符** ——
 * 系统处于浅色时它报 dark,于是「跟随系统」永远解析成深色。
 *
 * 而 `resources.configuration.uiMode` 是 Android 侧的唯一真相,
 * 直接读它没有任何中间层。所以这里把它暴露给 JS,前端在 Android 上
 * 优先用它、只在 Web 端才退回 matchMedia。
 *
 * 读的部分只做"查询",不自己监听:uiMode 变化会走 Activity 的
 * onConfigurationChanged(已在 MainActivity 声明),由那里 notify 一次。
 * 写的部分见下面的 setBarAppearance。
 *
 * ## 2026-12 新增 setBarAppearance:让状态栏跟着**页面实际主题**走
 *
 * 用户报"顶上有黑边"。真机截图采样:页面浅色 #F3F3F3,状态栏却是 #303030。
 * 根因是两套主题各走各的:
 *   · Capacitor 的 SystemBars 用 `resources.configuration.uiMode`(即**系统**深浅)
 *     决定状态栏图标明暗,并在浅色内容上给白色图标加一层黑色对比度 scrim;
 *   · Web 页面按用户选的模式(App 内「外观」)渲染,可能是"系统深色 + App 浅色"。
 * 两者不一致时,白色图标压着浅色页面 → 系统把那一条压暗成 #303030(= #F3F3F3
 * 上叠 80% 黑),看起来就是"大黑边"。
 *
 * 修法:前端每次解析出主题后调用一次 setBarAppearance({ dark }),由原生按
 * **页面真正的深浅**设置图标明暗与窗口底色。选中的值落 SharedPreferences,
 * 冷启动时 MainActivity 先按上次的值着色,减少远端页面加载期间的闪变。
 */
@CapacitorPlugin(name = "SystemTheme")
class SystemThemePlugin : Plugin() {

    private fun isSystemDark(): Boolean {
        val mode = activity?.resources?.configuration?.uiMode
            ?.and(Configuration.UI_MODE_NIGHT_MASK)
        return mode == Configuration.UI_MODE_NIGHT_YES
    }

    /** 查询当前系统是否为深色。同步语义,JS 侧用 Promise 接。 */
    @PluginMethod
    fun getSystemTheme(call: PluginCall) {
        call.resolve(JSObject().put("dark", isSystemDark()))
    }

    /** 让 JS 主动订阅:uiMode 变化时由 MainActivity 调 notifyThemeChange(). */
    @PluginMethod
    fun subscribe(call: PluginCall) {
        call.resolve()
    }

    /**
     * 按页面**解析后的主题**设置状态栏/导航栏。
     *
     * dark=true  → 深色页面:浅色图标 + #212121 底色
     * dark=false → 浅色页面:深色图标 + #F3F3F3 底色
     *
     * 为什么不能交给 SystemBars 自动推断:它读的是系统 uiMode,而页面读的是
     * 用户在 App 里选的模式,两者可以不同(见类注释)。
     */
    @PluginMethod
    fun setBarAppearance(call: PluginCall) {
        val dark = call.getBoolean("dark", false) ?: false
        val host = activity ?: run {
            call.reject("no activity")
            return
        }
        host.runOnUiThread {
            applyBarAppearance(host, dark)
            host.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_DARK, dark)
                .apply()
            call.resolve()
        }
    }

    /** 供 MainActivity 在 onConfigurationChanged 时调用。 */
    fun notifyThemeChange() {
        notifyListeners("change", JSObject().put("dark", isSystemDark()))
    }

    companion object {
        const val PREFS_NAME = "melodex_bar_appearance"
        const val KEY_DARK = "dark"

        // 与前端 fluent-light / fluent-dark 的页面底色、以及 values*/colors.xml
        // 的 melodex_background 必须一致;nativeBarTheme.test.mjs 会逐字对照。
        const val COLOR_LIGHT = 0xFFF3F3F3.toInt()
        const val COLOR_DARK = 0xFF212121.toInt()

        /**
         * 图标明暗用 WindowInsetsController(API 23+/26+ 都可用),
         * 底色用 decorView.setBackgroundColor —— 与 Capacitor SystemBars.setStyle
         * 的做法保持一致,避免两套代码互相覆盖出第三种状态。
         */
        fun applyBarAppearance(host: Activity, dark: Boolean) {
            val window = host.window
            val color = if (dark) COLOR_DARK else COLOR_LIGHT
            WindowCompat.getInsetsController(window, window.decorView).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
            // 与 Capacitor SystemBars.setStyle 相同:底色画在 decorView 上。
            window.decorView.setBackgroundColor(color)
            // API 35 起系统强制边到边,statusBarColor 已失效(底色由页面/decor 决定);
            // 更老的设备仍靠它给系统栏上色,这里补上,避免只在部分机型修好。
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                @Suppress("DEPRECATION")
                window.statusBarColor = color
                @Suppress("DEPRECATION")
                window.navigationBarColor = color
            }
        }
    }
}
