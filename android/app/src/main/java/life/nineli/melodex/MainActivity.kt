package life.nineli.melodex

import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.webkit.WebSettings
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(NativePlaybackPlugin::class.java)
        // 返回键必须由原生接管后再交给 JS 返回栈,否则按返回会直接退出 App
        // 而不是先收起弹窗/播放页。详见 SystemBackPlugin 的注释。
        registerPlugin(SystemBackPlugin::class.java)
        // 系统深浅色的**权威来源**。真机实测:WebView 的 prefers-color-scheme
        // 在本项目形态下报的值与系统不符,所以前端在 Android 上读这个插件。
        registerPlugin(SystemThemePlugin::class.java)
        super.onCreate(savedInstanceState)
        configureWebViewDarkMode()
        // 先用上次页面解析出的主题给状态栏着色,避免远端页面加载前那一段
        // 按系统深浅渲染出与页面相反的状态栏(用户看到的"黑边")。
        applyStoredBarAppearance()
        requestNotificationPermission()
    }

    /**
     * 关掉 WebView 的"算法反色",让页面自己按 token 渲染。
     *
     * 为什么必须关:本项目前端已有完整的深浅两套 Fluent token,配色由 CSS 全权决定。
     * 若允许算法反色,WebView 会对浅色页面强行做反色运算,把调过的对比度全部毁掉。
     *
     * 注意:光有这一步**不足以**让 prefers-color-scheme 跟随系统(真机实测),
     * 所以前端改用 SystemThemePlugin 读 uiMode —— 两者分工是:
     * 这个开关保证"页面不被反色",插件保证"知道系统到底是深还是浅"。
     */
    private fun configureWebViewDarkMode() {
        val settings: WebSettings = bridge?.webView?.settings ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            settings.isAlgorithmicDarkeningAllowed = false
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            @Suppress("DEPRECATION")
            settings.forceDark = WebSettings.FORCE_DARK_OFF
        }
    }

    /**
     * 系统深浅色切换时,Activity 会因 uiMode 变化走这里。
     * 需要做两件事:
     *   1. 重配 WebView(重建后设置会重置,不重配就会"切一次色就失灵");
     *   2. 通知 JS —— 前端据此重新解析主题,「跟随系统」才会真的跟着变。
     */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        configureWebViewDarkMode()
        // ★ 必须在 super 之后重新应用:super 会转发给 Capacitor 的 SystemBars,
        //   它按**系统** uiMode 重设图标明暗与窗口底色,会把页面主题设置覆盖掉。
        //   App 里选了固定浅色/深色时,系统深浅与页面主题本来就可以不一致。
        applyStoredBarAppearance()
        // 插件可能尚未注册完成(冷启动阶段),空安全处理。
        // PluginHandle.instance 是 private 字段,必须走 getInstance()。
        val plugin = bridge?.getPlugin("SystemTheme")?.instance as? SystemThemePlugin
        plugin?.notifyThemeChange()
    }

    /** 按页面上次解析出的主题给状态栏/导航栏着色(见 SystemThemePlugin 的类注释)。 */
    private fun applyStoredBarAppearance() {
        val dark = getSharedPreferences(SystemThemePlugin.PREFS_NAME, MODE_PRIVATE)
            .getBoolean(SystemThemePlugin.KEY_DARK, false)
        SystemThemePlugin.applyBarAppearance(this, dark)
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED
        ) return
        requestPermissions(
            arrayOf(android.Manifest.permission.POST_NOTIFICATIONS),
            NOTIFICATION_REQUEST_CODE,
        )
    }

    private companion object {
        const val NOTIFICATION_REQUEST_CODE = 1001
    }
}
