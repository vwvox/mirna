package app.mirna.dictation

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The last dictations, kept on this phone only (app-private storage) so words that couldn't be
 * typed are never lost. Mirna's dictation history lists them; turning the list off clears it.
 */
object Recent {
  private const val PREFS = "mirna_dictation_recent"
  const val KEEP = 25

  @Synchronized
  fun add(context: Context, text: String, app: String, delivery: Delivery) {
    if (text.isBlank()) return
    val list = list(context)
    val entry =
      JSONObject()
        .put("at", System.currentTimeMillis())
        .put("text", text)
        .put("app", app)
        .put("delivery", delivery.name.lowercase())
    val next = JSONArray().put(entry)
    for (i in 0 until minOf(list.length(), KEEP - 1)) next.put(list.get(i))
    save(context, next)
  }

  @Synchronized
  fun list(context: Context): JSONArray =
    try {
      JSONArray(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("items", "[]"))
    } catch (_: Throwable) {
      JSONArray()
    }

  /** Removes the dictation made at [at] (its id). */
  @Synchronized
  fun delete(context: Context, at: Long) {
    val list = list(context)
    val next = JSONArray()
    for (i in 0 until list.length()) {
      val entry = list.optJSONObject(i) ?: continue
      if (entry.optLong("at") != at) next.put(entry)
    }
    save(context, next)
  }

  @Synchronized
  fun clear(context: Context) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
  }

  private fun save(context: Context, items: JSONArray) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("items", items.toString()).apply()
  }
}
