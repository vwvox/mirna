package app.mirna.reminders

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.core.app.NotificationManagerCompat

/**
 * Opens what a reminder's button points to (a lesson's review, its walk
 * review) and clears the reminder, which Android leaves up for buttons that
 * open the app. Shows nothing itself.
 */
class ReminderOpenActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    NotificationManagerCompat.from(this).cancel(intent.getIntExtra(Reminders.EXTRA_NOTIFICATION, 0))
    val url = intent.getStringExtra(Reminders.EXTRA_URL)
    val open = url?.let {
      Intent(Intent.ACTION_VIEW, Uri.parse(it)).setPackage(packageName)
    } ?: packageManager.getLaunchIntentForPackage(packageName)
    try {
      open?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)?.let { startActivity(it) }
    } catch (error: ActivityNotFoundException) {
      packageManager.getLaunchIntentForPackage(packageName)?.let { startActivity(it) }
    }
    finish()
  }
}
