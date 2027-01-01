package ai.rigcode.playupdate

import android.content.Context
import android.util.Log
import com.google.android.play.core.appupdate.AppUpdateInfo
import com.google.android.play.core.appupdate.AppUpdateManager
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.InstallStateUpdatedListener
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.InstallStatus
import com.google.android.play.core.install.model.UpdateAvailability
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Google Play in-app updates for Rig's Play build, which can't update itself.
 *
 * `check()` asks Play for a newer version. One published with update priority 4 or 5 is required:
 * Play's full-screen update runs. Anything else is flexible: Play's prompt is shown once per
 * version and the download runs in the background (Play shows its progress). When it's done the
 * module sends `onDownloaded`, and `complete()` restarts Rig on the new version.
 */
class RigPlayUpdateModule : Module() {
  private var manager: AppUpdateManager? = null

  private val context: Context
    get() = requireNotNull(appContext.reactContext) { "React context is gone" }

  private val listener = InstallStateUpdatedListener { state ->
    if (state.installStatus() == InstallStatus.DOWNLOADED) sendEvent(DOWNLOADED)
  }

  private fun manager(): AppUpdateManager =
    manager ?: AppUpdateManagerFactory.create(context.applicationContext).also {
      it.registerListener(listener)
      manager = it
    }

  override fun definition() = ModuleDefinition {
    Name("RigPlayUpdate")
    Events(DOWNLOADED)

    Function("check") { check() }

    Function("complete") { manager?.completeUpdate() }

    OnDestroy {
      manager?.unregisterListener(listener)
      manager = null
    }
  }

  private fun check() {
    manager().appUpdateInfo
      .addOnSuccessListener { info ->
        when {
          info.installStatus() == InstallStatus.DOWNLOADED -> sendEvent(DOWNLOADED)
          // Play reports any update Rig started as in progress, a background download too. Only
          // a required update that was interrupted (Rig closed mid-way) goes back to full screen.
          info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS ->
            if (prefs().getInt(STARTED_TYPE, -1) == AppUpdateType.IMMEDIATE) {
              start(info, AppUpdateType.IMMEDIATE)
            }
          info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE -> {
            if (info.updatePriority() >= REQUIRED_PRIORITY &&
              info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE)
            ) {
              start(info, AppUpdateType.IMMEDIATE)
            } else if (info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE) &&
              prefs().getInt(PROMPTED, 0) != info.availableVersionCode()
            ) {
              start(info, AppUpdateType.FLEXIBLE)
            }
          }
        }
      }
      // Not installed from Play (the GitHub APK, a dev build): nothing to offer.
      .addOnFailureListener { Log.i(TAG, "No Play update info: ${it.message}") }
  }

  /** Opens Play's update screen. A version counts as offered only once Play has shown it. */
  private fun start(info: AppUpdateInfo, type: Int) {
    val activity = appContext.currentActivity ?: return
    runCatching {
      manager().startUpdateFlow(info, activity, AppUpdateOptions.newBuilder(type).build())
        .addOnSuccessListener {
          prefs().edit()
            .putInt(PROMPTED, info.availableVersionCode())
            .putInt(STARTED_TYPE, type)
            .apply()
        }
        .addOnFailureListener { Log.w(TAG, "Couldn't show the Play update", it) }
    }.onFailure { Log.w(TAG, "Couldn't start the Play update", it) }
  }

  private fun prefs() = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private companion object {
    const val TAG = "RigPlayUpdate"
    const val DOWNLOADED = "onDownloaded"
    const val PREFS = "rig_play_update"
    const val PROMPTED = "prompted_version"
    /** The kind of update Rig last opened Play's screen for (AppUpdateType). */
    const val STARTED_TYPE = "started_type"
    /** Play update priority (0..5, set per release) from which an update is required. */
    const val REQUIRED_PRIORITY = 4
  }
}
