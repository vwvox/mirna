package app.mirna.dictation

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class DictationModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("MirnaDictation")

    /** Whether dictation is switched on in Android, running, and can use the microphone. */
    Function("status") {
      JSONObject()
        .put("enabled", DictationService.enabled(context))
        .put("running", DictationService.running)
        .put("microphone", context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
        .put("rules", DictationCore.available)
        .toString()
    }

    /** Saves the settings the service reads at the start of each dictation (keys encrypted). */
    Function("configure") { json: String ->
      DictationLog.init(context)
      DictationStore.save(context, json)
    }

    /** Opens Android's page for Mirna dictation, or the accessibility list where that isn't possible. */
    Function("openAccessibilitySettings") {
      val details =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          Intent("android.settings.ACCESSIBILITY_DETAILS_SETTINGS")
            .putExtra(Intent.EXTRA_COMPONENT_NAME, DictationService.component(context).flattenToString())
        } else null
      open(details) || open(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
    }

    /** Opens Mirna's App info, where a sideloaded app's restricted settings are allowed. */
    Function("openAppInfo") {
      open(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
    }

    Function("recent") { Recent.list(context).toString() }

    Function("clearRecent") { Recent.clear(context) }

    Function("deleteRecent") { at: Double -> Recent.delete(context, at.toLong()) }

    /** Copies a recent dictation, marked sensitive so Android doesn't preview it. */
    Function("copy") { text: String -> FieldWriter.putOnClipboard(context, text) }
  }

  private fun open(intent: Intent?): Boolean {
    intent ?: return false
    return try {
      val activity = appContext.currentActivity
      if (activity != null) activity.startActivity(intent)
      else context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      true
    } catch (_: Throwable) {
      false
    }
  }
}
