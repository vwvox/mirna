package app.mirna.dictation

import android.os.SystemClock
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.json.JSONArray
import org.json.JSONObject

/** What to type after cleanup, as decided by the Mac's rules. */
sealed class Refined {
  /** Type [text]; [cleaned] says whether the model's version passed the checks. */
  data class Type(val text: String, val cleaned: Boolean, val reason: String?) : Refined()

  /** Put [text] in place of the selection. */
  data class Edited(val text: String) : Refined()

  /** Type nothing; the selection stays as it was. */
  data class EditFailed(val reason: String?) : Refined()

  object Cancelled : Refined()

  object Empty : Refined()
}

/**
 * Cleans up a finished dictation, or edits the selection by voice, through the one model the
 * person chose. The rules for whether a call happens, its prompt, its deadline and which reply
 * may be typed are `dictation-core`'s; this only makes the call. A failure types the raw words
 * (cleanup) or nothing (an edit), and there's never a second route.
 */
object Refine {
  private val pool = Executors.newCachedThreadPool { Thread(it, "mirna-dictation-refine") }

  fun run(
    config: DictationConfig,
    operationId: String,
    text: String,
    selection: String?,
    before: String?,
    style: String,
    cancel: Cancel,
  ): Refined {
    val request =
      JSONObject()
        .put("operationId", operationId)
        .put("nowMs", System.currentTimeMillis())
        .put("text", text)
        .put("selection", selection ?: JSONObject.NULL)
        .put("policy", JSONObject().put("cleanup", config.cleanup).put("voiceEdit", config.voiceEdit))
        .put("modelReady", config.polish != null)
        .put("terms", JSONArray(config.terms))
        .put(
          "replacements",
          JSONArray(config.replacements.map { (from, to) -> JSONObject().put("from", from).put("to", to) }),
        )
        .put("instructions", config.instructions.ifBlank { null } ?: JSONObject.NULL)
        .put("style", style)
        .put("before", before ?: JSONObject.NULL)
        .put("context", JSONObject.NULL)
    val plan = DictationCore.plan(request) ?: return fallback(text, selection)
    if (plan.optString("type") == "done") return outcome(plan.optJSONObject("outcome"), text, selection)
    val call = plan.optJSONObject("call") ?: return fallback(text, selection)
    val pending = plan.optJSONObject("pending") ?: return fallback(text, selection)
    val endpoint = config.polish ?: return fallback(text, selection)
    val deadline = call.optInt("deadlineMs", 6_000)
    val started = SystemClock.elapsedRealtime()
    val task =
      pool.submit(
        Callable {
          TextModel.ask(endpoint, call.optString("system"), call.optString("prompt"), deadline, cancel)
        }
      )
    val reply =
      try {
        JSONObject().put("type", "text").put("text", task.get(deadline.toLong(), TimeUnit.MILLISECONDS))
      } catch (_: TimeoutException) {
        task.cancel(true)
        JSONObject().put("type", "timedOut")
      } catch (_: Throwable) {
        JSONObject().put("type", if (cancel.cancelled) "cancelled" else "failed")
      }
    if (cancel.cancelled) return Refined.Cancelled
    DictationLog.event(
      "dictation_polished",
      mapOf("elapsed_ms" to SystemClock.elapsedRealtime() - started, "reply" to reply.optString("type")),
    )
    val settled = DictationCore.settle(pending, reply) ?: return fallback(text, selection)
    return outcome(settled, text, selection)
  }

  private fun outcome(outcome: JSONObject?, text: String, selection: String?): Refined {
    outcome ?: return fallback(text, selection)
    val reason = outcome.optString("reason", "").ifEmpty { null }
    return when (outcome.optString("type")) {
      "cleaned" -> Refined.Type(outcome.optString("text"), cleaned = true, reason = null)
      "raw" -> Refined.Type(outcome.optString("text"), cleaned = false, reason = reason)
      "edited" -> Refined.Edited(outcome.optString("text"))
      "editFailed" -> Refined.EditFailed(reason)
      "cancelled" -> Refined.Cancelled
      "empty" -> Refined.Empty
      else -> fallback(text, selection)
    }
  }

  /** The rules couldn't be reached: the words as heard, and never anything over a selection. */
  private fun fallback(text: String, selection: String?): Refined {
    if (!selection.isNullOrEmpty()) return Refined.EditFailed("failed")
    val trimmed = text.trim()
    return if (trimmed.isEmpty()) Refined.Empty else Refined.Type(trimmed, cleaned = false, reason = "failed")
  }
}
