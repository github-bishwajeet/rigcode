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
          // A required update that was interrupted (Rig closed mid-way): carry on.
          info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS ->
            start(info, AppUpdateType.IMMEDIATE)
          info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE -> {
            if (info.updatePriority() >= REQUIRED_PRIORITY &&
              info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE)
            ) {
              start(info, AppUpdateType.IMMEDIATE)
            } else if (info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE)) {
              val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
              if (prefs.getInt(PROMPTED, 0) != info.availableVersionCode()) {
                prefs.edit().putInt(PROMPTED, info.availableVersionCode()).apply()
                start(info, AppUpdateType.FLEXIBLE)
              }
            }
          }
        }
      }
      // Not installed from Play (the GitHub APK, a dev build): nothing to offer.
      .addOnFailureListener { Log.i(TAG, "No Play update info: ${it.message}") }
  }

  private fun start(info: AppUpdateInfo, type: Int) {
    val activity = appContext.currentActivity ?: return
    runCatching {
      manager().startUpdateFlow(info, activity, AppUpdateOptions.newBuilder(type).build())
    }.onFailure { Log.w(TAG, "Couldn't start the Play update", it) }
  }

  private companion object {
    const val TAG = "RigPlayUpdate"
    const val DOWNLOADED = "onDownloaded"
    const val PREFS = "rig_play_update"
    const val PROMPTED = "prompted_version"
    /** Play update priority (0..5, set per release) from which an update is required. */
    const val REQUIRED_PRIORITY = 4
  }
}
