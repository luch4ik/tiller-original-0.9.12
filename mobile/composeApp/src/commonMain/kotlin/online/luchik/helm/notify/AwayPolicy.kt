package online.luchik.helm.notify

/**
 * Pure decisions for the away-mode foreground service. Android kills the process when a service
 * started with startForegroundService() stops or times out without startForeground(); the only
 * safe answer to a refused or withdrawn foreground budget is to stop asking from the background
 * for a while.
 *
 * The cooldown used to bind every caller, including a visible activity, so one refusal (a system
 * restart after a low-memory kill, owner audit 2026-10-24) silenced background alerts for six
 * hours and opening the app did not bring them back.
 */
object AwayPolicy {
    /** How long background callers stop requesting foreground starts after a refusal or a system timeout. */
    const val FGS_COOLDOWN_MS: Long = 6L * 60 * 60 * 1000

    enum class StartAction { StartForeground, SkipBlocked }

    /**
     * [visible]: the caller is an activity the owner is looking at. Android always lets a visible
     * app enter the foreground, so a start from there cannot end in the process kill the cooldown
     * guards against.
     */
    fun startAction(nowMs: Long, blockedUntilMs: Long, visible: Boolean = false): StartAction =
        if (!visible && blockedUntilMs > nowMs) StartAction.SkipBlocked else StartAction.StartForeground

    /**
     * Whether a refused foreground entry arms the cooldown. Only an explicit start
     * (startForegroundService, a non-null intent) can end in a kill when retried; Android restarting
     * the sticky service after killing the process (a null intent) is always refused from the
     * background and cannot, so it must not silence alerts for hours.
     */
    fun armsCooldown(explicitStart: Boolean): Boolean = explicitStart
}
