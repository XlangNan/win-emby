package com.weave.player

import android.graphics.Color
import android.media.AudioManager
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    private var bridge: MpvBridge? = null
    private var exo: ExoBridge? = null
    private var web: WebView? = null

    private var musicOn = false

    // ───────── 小窗播放（画中画） ─────────
    @Volatile private var pipEnabled = true
    private var pipPending = false     // 已请求进小窗、系统还没回调
    private var pipActive = false      // 当前在小窗里

    inner class PipBridge {
        @android.webkit.JavascriptInterface
        fun setEnabled(on: Boolean) { pipEnabled = on }
    }

    /** 有视频正在播放时进入小窗；返回是否已请求 */
    private fun tryEnterPip(): Boolean {
        if (!pipEnabled || android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.O) return false
        if (!packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false
        val sz = bridge?.playingVideoSize() ?: exo?.playingVideoSize() ?: return false
        return try {
            // 系统只接受 1:2.39 ~ 2.39:1 的比例
            val r = (sz[0].toDouble() / sz[1]).coerceIn(0.43, 2.39)
            val params = android.app.PictureInPictureParams.Builder()
                .setAspectRatio(android.util.Rational((r * 1000).toInt(), 1000))
                .build()
            pipPending = true
            val ok = enterPictureInPictureMode(params)
            if (!ok) pipPending = false
            ok
        } catch (_: Throwable) { pipPending = false; false }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        tryEnterPip()
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: android.content.res.Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        pipPending = false
        pipActive = isInPictureInPictureMode
        bridge?.setPipMode(isInPictureInPictureMode)
        exo?.setPipMode(isInPictureInPictureMode)
        // 网页端：小窗里隐藏全部界面，只留下面的画面
        web?.evaluateJavascript("document.documentElement.classList.toggle('pip',$isInPictureInPictureMode)", null)
        // 小窗被点了「关闭」：此时页面已经不在前台，暂停播放
        if (!isInPictureInPictureMode && !lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)) {
            bridge?.pauseForBackground(); exo?.pauseForBackground()
        }
    }

    override fun onStop() {
        super.onStop()
        // 还在小窗状态却停止了（关闭小窗 / 息屏）：暂停，免得后台一直出声
        if (pipActive) { bridge?.pauseForBackground(); exo?.pauseForBackground() }
    }
    private var wake: android.os.PowerManager.WakeLock? = null

    /** 网页里的音乐在播放时：保持 CPU 唤醒，切到后台 / 息屏后继续出声 */
    inner class MusicKeep {
        @android.webkit.JavascriptInterface
        fun playing(on: Boolean) {
            runOnUiThread {
                musicOn = on
                try {
                    if (on) {
                        if (wake == null) {
                            val pm = getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
                            wake = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "weave:music")
                            wake?.setReferenceCounted(false)
                        }
                        // 每次调用都先释放再重新申请：JS 端播放中会定期续期，不会 4 小时后悄悄失效
                        if (wake?.isHeld == true) wake?.release()
                        wake?.acquire(4 * 60 * 60 * 1000L)
                    } else if (wake?.isHeld == true) {
                        wake?.release()
                    }
                } catch (_: Exception) { }
            }
        }
    }

    private var askedNotif = false

    /** 网页把当前歌曲 / 播放状态交给原生，用来显示状态栏、锁屏的通知 */
    inner class MusicNotifBridge {
        @android.webkit.JavascriptInterface
        fun update(json: String) {
            runOnUiThread {
                try {
                    // Android 13+ 要先授权「通知」，只在第一次播放时问一次
                    if (android.os.Build.VERSION.SDK_INT >= 33 && !askedNotif &&
                        checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        askedNotif = true
                        requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 71)
                    }
                    val o = org.json.JSONObject(json)
                    MusicService.push(
                        this@MainActivity, o.optString("title"), o.optString("artist"), o.optString("album"), o.optString("cover"),
                        o.optLong("dur"), o.optLong("pos"), o.optBoolean("playing"),
                    )
                } catch (_: Exception) { }
            }
        }

        @android.webkit.JavascriptInterface
        fun clear() { runOnUiThread { try { MusicService.clear(this@MainActivity) } catch (_: Exception) { } } }
    }

    override fun onCreate(savedInstanceState: android.os.Bundle?) {
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(Color.BLACK))
        // 所有安卓版本统一成「内容铺满全屏 + 透明系统栏」。不设的话，部分手机（Android 14 及以下 / 国产 ROM）
        // 会用系统主题色涂状态栏（紫色）和导航栏（白色）
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        // 手机音量键始终调「媒体音量」
        volumeControlStream = AudioManager.STREAM_MUSIC
        // 和主流流媒体 App 一样：平时锁竖屏，只有播放时才横屏
        requestedOrientation = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        // 软键盘弹出时让内容区缩小（配合下面的 IME 留白）
        window.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)

        // 深色界面：状态栏 / 导航栏用浅色图标；内容区按系统栏和刘海留白（播放全屏时不留）
        val ic = WindowCompat.getInsetsController(window, window.decorView)
        ic.isAppearanceLightStatusBars = false
        ic.isAppearanceLightNavigationBars = false
        val content = findViewById<android.view.ViewGroup>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
            if (MpvBridge.fullscreen) {
                v.setPadding(0, 0, 0, 0)
            } else {
                val m = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                // 顶部不留白：网页自己按 --sat 留（详情页要让图片铺到状态栏下面）
                // 手机主界面：底部也不留白（网页铺到导航栏下面，导航栏透明）；其余页面照旧留出导航栏高度
                // 软键盘弹出时：底部留出键盘高度，网页可视区域随之缩小，输入框不会被键盘盖住
                val imeOn = insets.isVisible(WindowInsetsCompat.Type.ime())
                val imeB = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
                val bottom = if (imeOn) imeB else if (MpvBridge.edgeBottom) 0 else m.bottom
                v.setPadding(m.left, 0, m.right, bottom)
            }
            WindowInsetsCompat.CONSUMED
        }
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.setBackgroundColor(Color.TRANSPARENT)
        val b = MpvBridge(this, webView)
        bridge = b
        webView.addJavascriptInterface(b, "AndroidMpv")
        val ex = ExoBridge(this, webView)
        exo = ex
        webView.addJavascriptInterface(ex, "AndroidExo")
        webView.addJavascriptInterface(NetBridge(webView), "AndroidNet")
        webView.addJavascriptInterface(DlnaBridge(this, webView), "AndroidDlna")
        webView.addJavascriptInterface(PipBridge(), "AndroidPip")
        web = webView
        webView.addJavascriptInterface(MusicKeep(), "AndroidMusic")
        webView.addJavascriptInterface(MusicNotifBridge(), "AndroidMusicNotif")
        // 通知栏 / 锁屏按钮 → 网页里的播放器
        MusicService.onCommand = { c, a ->
            runOnUiThread { web?.evaluateJavascript("window.__musicCmd&&window.__musicCmd('$c',$a)", null) }
        }
    }

    override fun onPause() {
        // 进小窗时页面也会走 onPause，但视频要继续播，所以这里不暂停
        if (!pipPending && !pipActive) {
            bridge?.pauseForBackground()
            exo?.pauseForBackground()
        }
        super.onPause()
        // 音乐在播放：不让 WebView 跟着暂停，后台继续播
        if (musicOn) web?.onResume()
    }

    override fun onDestroy() {
        MusicService.onCommand = null
        try { MusicService.clear(this) } catch (_: Exception) { }
        try { if (wake?.isHeld == true) wake?.release() } catch (_: Exception) { }
        bridge?.release()
        exo?.destroy()
        super.onDestroy()
    }
}
