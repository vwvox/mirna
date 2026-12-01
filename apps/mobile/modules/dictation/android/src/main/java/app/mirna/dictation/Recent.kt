package app.mirna.dictation

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The last few dictations, kept on this phone only (app-private storage) so words that couldn't
 * be typed are never lost. Settings › Dictation lists them; turning the list off clears it.
 */
object Recent {
  private const val PREFS = "mirna_dictation_recent"
  private const val KEEP = 10

  fun add(context: Context, text: String, app: String, delivery: Delivery) {
    if (text.isBlank()) return
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val list = list(context)
    val entry =
      JSONObject()
        .put("at", System.currentTimeMillis())
        .put("text", text)
        .put("app", app)
        .put("delivery", delivery.name.lowercase())
    val next = JSONArray().put(entry)
    for (i in 0 until minOf(list.length(), KEEP - 1)) next.put(list.get(i))
    prefs.edit().putString("items", next.toString()).apply()
  }

  fun list(context: Context): JSONArray =
    try {
      JSONArray(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("items", "[]"))
    } catch (_: Throwable) {
      JSONArray()
    }

  fun clear(context: Context) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
  }
}
