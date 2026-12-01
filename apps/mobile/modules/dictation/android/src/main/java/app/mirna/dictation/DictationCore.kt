package app.mirna.dictation

import org.json.JSONObject

/** How a dictation lands at the caret: what to type, and whether it goes over the period before. */
data class CaretFit(val text: String, val join: Boolean)

/**
 * The Mac's dictation text rules (`crates/dictation-core`): the cleanup prompt, the checks a
 * model reply must pass before it's typed, and fitting text at the caret. They come from the
 * Rust library `crates/dictation-android`, so the phone and the Mac write the same way.
 *
 * When the library is missing every call falls back to typing the words as heard.
 */
object DictationCore {
  private val loaded: Boolean =
    try {
      System.loadLibrary("mirna_dictation")
      true
    } catch (_: Throwable) {
      false
    }

  @JvmStatic private external fun prepare(request: String): String

  @JvmStatic private external fun resolve(pending: String, reply: String): String

  @JvmStatic private external fun fit(request: String): String

  val available: Boolean
    get() = loaded

  /** A `RefineRequest` in, a `RefinePlan` out, or null when the rules can't be reached. */
  fun plan(request: JSONObject): JSONObject? = call { prepare(request.toString()) }

  /** What to type once the model call settled: a `RefineOutcome`, or null. */
  fun settle(pending: JSONObject, reply: JSONObject): JSONObject? =
    call { resolve(pending.toString(), reply.toString()) }

  fun fitToCaret(text: String, before: String?, canJoin: Boolean): CaretFit {
    val request =
      JSONObject().put("text", text).put("before", before ?: JSONObject.NULL).put("canJoin", canJoin)
    val result = call { fit(request.toString()) } ?: return CaretFit(text, false)
    return CaretFit(result.optString("text", text), result.optBoolean("join", false))
  }

  private fun call(block: () -> String): JSONObject? {
    if (!loaded) return null
    return try {
      JSONObject(block()).takeIf { !it.has("error") }
    } catch (_: Throwable) {
      null
    }
  }
}
