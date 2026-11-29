package app.mirna.reminders

import android.content.Context
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class ReviewRemindersModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("MirnaReviewReminders")

    /** Replaces the reminders set before; returns how many are set now. */
    Function("scheduleReminders") { json: String, keepGroups: List<String> ->
      Reminders.schedule(context, Reminders.parse(json), keepGroups.toSet())
    }

    Function("postNow") { json: String ->
      Reminders.post(context, JSONObject(json))
    }

    Function("canPostNotifications") {
      Reminders.canPost(context)
    }
  }
}
