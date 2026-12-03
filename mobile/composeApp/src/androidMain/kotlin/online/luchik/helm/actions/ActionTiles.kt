package online.luchik.helm.actions

import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import online.luchik.helm.AppContext

/**
 * Quick Settings tiles for the two actions worth one swipe. A tap hands the action to
 * [ActionWorker] directly (no activity, so nothing to collapse or launch); the job reports with a
 * toast, and a gate result also leaves a notification. A gate never runs from the lock screen:
 * the tile asks for the unlock first.
 */
abstract class ActionTileService(private val actionId: String, private val requireUnlock: Boolean, private val hint: String) : TileService() {
    private val main = Handler(Looper.getMainLooper())

    override fun onStartListening() {
        super.onStartListening()
        rest()
    }

    override fun onClick() {
        super.onClick()
        AppContext.ensure(applicationContext)
        val run = Runnable {
            ActionWorker.enqueue(applicationContext, actionId, source = "tile", confirm = true)
            qsTile?.apply { state = Tile.STATE_ACTIVE; updateTile() }
            main.postDelayed({ rest() }, 2_000)
        }
        if (requireUnlock && isLocked) unlockAndRun(run) else run.run()
    }

    private fun rest() {
        qsTile?.apply {
            state = Tile.STATE_INACTIVE
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) subtitle = hint
            updateTile()
        }
    }
}

class GateTileService : ActionTileService("gate.btzet", requireUnlock = true, hint = "Tap to open")
class LightsTileService : ActionTileService("lights.all.off", requireUnlock = false, hint = "All off")
