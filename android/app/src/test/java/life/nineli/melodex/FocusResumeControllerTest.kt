package life.nineli.melodex

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FocusResumeControllerTest {
    @Test
    fun waitsForQuietWindowBeforeResuming() {
        val controller = FocusResumeController(quietMs = 1_500L)
        controller.onFocusLost(10_000L)

        assertTrue(controller.isAwaiting)
        assertFalse(controller.shouldResume(10_000L, otherPlaybackActive = false))
        assertFalse(controller.shouldResume(11_499L, otherPlaybackActive = false))
        assertTrue(controller.shouldResume(11_500L, otherPlaybackActive = false))
    }

    @Test
    fun otherPlaybackKeepsResettingQuietWindow() {
        val controller = FocusResumeController(quietMs = 1_500L)
        controller.onFocusLost(0L)

        assertFalse(controller.shouldResume(500L, otherPlaybackActive = false))
        assertFalse(controller.shouldResume(1_000L, otherPlaybackActive = true))
        assertFalse(controller.shouldResume(2_000L, otherPlaybackActive = false))
        assertFalse(controller.shouldResume(2_499L, otherPlaybackActive = false))
        assertTrue(controller.shouldResume(2_500L, otherPlaybackActive = false))
    }

    @Test
    fun briefGapBetweenOtherAppEpisodesDoesNotTriggerResume() {
        val controller = FocusResumeController(quietMs = 1_500L)
        controller.onFocusLost(0L)

        // 对方播放中
        assertFalse(controller.shouldResume(500L, otherPlaybackActive = true))
        assertFalse(controller.shouldResume(1_900L, otherPlaybackActive = true))
        // 切集瞬间空档只有几百毫秒, 不足以填满静默期
        assertFalse(controller.shouldResume(2_000L, otherPlaybackActive = false))
        assertFalse(controller.shouldResume(2_400L, otherPlaybackActive = false))
        // 对方又开始了 → 静默计时清零
        assertFalse(controller.shouldResume(2_500L, otherPlaybackActive = true))
        assertFalse(controller.shouldResume(3_999L, otherPlaybackActive = false))
        assertTrue(controller.shouldResume(4_000L, otherPlaybackActive = false))
    }

    @Test
    fun callInProgressIsTreatedAsActivePlayback() {
        val controller = FocusResumeController(quietMs = 1_500L)
        controller.onFocusLost(0L)

        assertFalse(controller.shouldResume(5_000L, otherPlaybackActive = true))
        assertFalse(controller.shouldResume(6_499L, otherPlaybackActive = false))
        assertTrue(controller.shouldResume(6_500L, otherPlaybackActive = false))
    }

    @Test
    fun cancelStopsResumingUntilNextFocusLoss() {
        val controller = FocusResumeController(quietMs = 1_500L)
        controller.onFocusLost(0L)
        controller.cancel()

        assertFalse(controller.isAwaiting)
        assertFalse(controller.shouldResume(10_000L, otherPlaybackActive = false))

        controller.onFocusLost(20_000L)
        assertTrue(controller.isAwaiting)
        assertFalse(controller.shouldResume(21_000L, otherPlaybackActive = false))
        assertTrue(controller.shouldResume(21_500L, otherPlaybackActive = false))
    }

    @Test
    fun unseenOtherPlaybackWaitsForLongerSettleWindow() {
        val controller = FocusResumeController(quietMs = 1_500L, unseenQuietMs = 5_000L)
        controller.onFocusLost(0L)

        // 没看到对方出声(可能在缓冲), 不能按短静默期抢回焦点
        assertFalse(controller.shouldResume(3_000L, otherPlaybackActive = false))
        assertFalse(controller.shouldResume(4_999L, otherPlaybackActive = false))
        assertTrue(controller.shouldResume(5_000L, otherPlaybackActive = false))
    }

    @Test
    fun onceOtherPlaybackWasObservedShortQuietWindowApplies() {
        val controller = FocusResumeController(quietMs = 1_500L, unseenQuietMs = 5_000L)
        controller.onFocusLost(0L)

        assertFalse(controller.shouldResume(500L, otherPlaybackActive = true))
        assertFalse(controller.shouldResume(1_999L, otherPlaybackActive = false))
        assertTrue(controller.shouldResume(2_000L, otherPlaybackActive = false))
    }

    @Test
    fun idleControllerNeverResumes() {
        val controller = FocusResumeController(quietMs = 1_500L)
        assertFalse(controller.isAwaiting)
        assertFalse(controller.shouldResume(100_000L, otherPlaybackActive = false))
    }
}
