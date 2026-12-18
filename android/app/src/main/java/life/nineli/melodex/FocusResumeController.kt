package life.nineli.melodex

/**
 * 其他应用抢走音频焦点结束后的自动续播判定。
 *
 * 背景: 其他应用用 AUDIOFOCUS_GAIN 抢焦点时(实测短视频 app 就是 req=1),
 * 系统给 ExoPlayer 发 AUDIOFOCUS_LOSS, media3 会暂停播放并主动放弃焦点 ——
 * 对方释放焦点时系统不会再通知我们, 用户只能每次手动点播放。
 * 对方用瞬态焦点却一直不归还(播放早已停下)时, 同样走这套等待判定。
 *
 * 续播条件: 失焦后连续 [quietMs] 没有任何其他应用在播放(且不在通话中)。
 * 静默期是为了避开对方切集时 abandon→request 的瞬间空档(模拟器实测同一 app
 * 15~50ms 内又抢回焦点): 否则会在两集之间续播, 又被对方立刻打断。
 *
 * 还没观察到对方出声时用更长的 [unseenQuietMs]: 对方抢了焦点但还在缓冲/尚未起播时
 * 直接续播会把焦点抢回来(ExoPlayer 系播放器收到 LOSS 会自己暂停), 把对方视频按停。
 */
internal class FocusResumeController(
    private val quietMs: Long,
    private val unseenQuietMs: Long = quietMs,
) {
    var isAwaiting: Boolean = false
        private set

    private var quietSinceMs: Long = 0L
    private var observedOtherPlayback: Boolean = false

    /** 焦点被其他应用永久抢走(playWhenReady 因 AUDIO_FOCUS_LOSS 变为 false)。 */
    fun onFocusLost(nowMs: Long) {
        isAwaiting = true
        quietSinceMs = nowMs
        observedOtherPlayback = false
    }

    fun cancel() {
        isAwaiting = false
    }

    /**
     * 轮询调用: 静默期已满则返回 true, 调用方应重新请求焦点并续播。
     * 只要仍观察到其他应用在播放/通话中, 静默计时就从头开始。
     */
    fun shouldResume(nowMs: Long, otherPlaybackActive: Boolean): Boolean {
        if (!isAwaiting) return false
        if (otherPlaybackActive) {
            observedOtherPlayback = true
            quietSinceMs = nowMs
            return false
        }
        val requiredQuietMs = if (observedOtherPlayback) quietMs else unseenQuietMs
        return nowMs - quietSinceMs >= requiredQuietMs
    }
}
