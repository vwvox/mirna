package app.mirna.reminders

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

/** Posts a reminder when its alarm goes off, and handles Tomorrow and Skip. */
class ReminderReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    when (intent.action) {
      Intent.ACTION_BOOT_COMPLETED -> Reminders.restore(context)
      Reminders.ACTION_SHOW -> {
        val reminder = reminderOf(intent) ?: return
        if (!Reminders.firstToGoOff(context, reminder)) return
        if (intent.getBooleanExtra(Reminders.EXTRA_SNOOZED, false)) {
          Reminders.shownSnoozed(context, reminder)
        }
        Reminders.post(context, reminder)
      }
      Reminders.ACTION_TOMORROW -> {
        cancel(context, intent)
        reminderOf(intent)?.let { Reminders.snooze(context, it) }
      }
      Reminders.ACTION_DISMISS -> cancel(context, intent)
    }
  }

  private fun cancel(context: Context, intent: Intent) {
    val id = intent.getIntExtra(Reminders.EXTRA_NOTIFICATION, 0)
    NotificationManagerCompat.from(context).cancel(id)
  }

  private fun reminderOf(intent: Intent): JSONObject? = try {
    intent.getStringExtra(Reminders.EXTRA_REMINDER)?.let { JSONObject(it) }
  } catch (error: Exception) {
    null
  }
}
