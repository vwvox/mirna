package app.mirna.dictation

import android.content.Context
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import org.json.JSONObject

/**
 * Content-free timing lines for dictation: numbers, outcomes and provider ids, never words or
 * audio. They go to logcat and to the phone's problem log (`diagnostics/mirna-phone.log`), which
 * the Mac receives with each sync, so a slow or failed dictation on the phone can be diagnosed.
 */
object DictationLog {
  private const val TAG = "MirnaDictation"
  @Volatile private var file: File? = null

  fun init(context: Context) {
    file = File(File(context.filesDir, "diagnostics"), "mirna-phone.log")
  }

  fun event(name: String, detail: Map<String, Any?> = emptyMap(), level: String = "info") {
    val json = JSONObject()
    detail.forEach { (k, v) -> if (v != null) json.put(k, v) }
    Log.i(TAG, "$name $json")
    val target = file ?: return
    try {
      val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
      format.timeZone = TimeZone.getTimeZone("UTC")
      val line = JSONObject().put("at", format.format(Date())).put("level", level).put("event", name)
      if (json.length() > 0) line.put("detail", json)
      synchronized(this) {
        target.parentFile?.mkdirs()
        target.appendText(line.toString() + "\n")
      }
    } catch (_: Throwable) {}
  }
}
