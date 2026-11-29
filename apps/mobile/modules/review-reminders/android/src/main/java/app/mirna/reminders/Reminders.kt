package app.mirna.reminders

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * Review reminders: notifications Android posts at their time from an alarm
 * (inexact, allowed while idle), so nothing has to run in the meantime.
 *
 * A reminder is JSON from the app: `id`, `group`, `atMs`, `title`, `body`,
 * `url` (what tapping it opens) and up to three `actions`, each with a
 * `label` and a `kind`: `open` (its `url`), `tomorrow` (the same reminder in
 * 24 hours) or `dismiss`.
 */
object Reminders {
  const val CHANNEL_ID = "mirna_reviews"
  const val ACTION_SHOW = "app.mirna.reminders.SHOW"
  const val ACTION_TOMORROW = "app.mirna.reminders.TOMORROW"
  const val ACTION_DISMISS = "app.mirna.reminders.DISMISS"
  const val EXTRA_REMINDER = "reminder"
  const val EXTRA_SNOOZED = "snoozed"
  const val EXTRA_URL = "url"
  const val EXTRA_NOTIFICATION = "notification"

  private const val PREFS = "mirna_reminders"
  private const val KEY_SCHEDULED = "scheduled"
  private const val KEY_SNOOZED = "snoozed"
  private const val KEY_POSTED = "posted"
  private const val POSTED_KEPT = 40
  private const val WINDOW_MS = 10L * 60 * 1000
  private const val DAY_MS = 24L * 60 * 60 * 1000
  private const val MAX_ACTIONS = 3
  private const val SERRA = 0xFF2E4A3B.toInt()

  fun notificationId(reminder: JSONObject) = reminder.getString("id").hashCode()

  fun canPost(context: Context): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      return false
    }
    return NotificationManagerCompat.from(context).areNotificationsEnabled()
  }

  /**
   * Replaces every reminder set before with these. One put off till tomorrow
   * stays while its group is still wanted (the lesson isn't reviewed yet).
   * Returns how many alarms are set.
   */
  @Synchronized
  fun schedule(context: Context, reminders: List<JSONObject>, keepGroups: Set<String>): Int {
    val now = System.currentTimeMillis()
    for (old in load(context, KEY_SCHEDULED)) cancelAlarm(context, old, snoozed = false)
    val snoozed = load(context, KEY_SNOOZED).filter { reminder ->
      val keep = reminder.optString("group") in keepGroups && reminder.optLong("atMs") > now
      if (!keep) cancelAlarm(context, reminder, snoozed = true)
      keep
    }
    val upcoming = reminders.filter { it.optLong("atMs") > now }
    for (reminder in upcoming) setAlarm(context, reminder, snoozed = false)
    save(context, KEY_SCHEDULED, upcoming)
    save(context, KEY_SNOOZED, snoozed)
    return upcoming.size + snoozed.size
  }

  /** "Tomorrow": the same reminder 24 hours from now. */
  @Synchronized
  fun snooze(context: Context, reminder: JSONObject) {
    val later = JSONObject(reminder.toString()).put("atMs", System.currentTimeMillis() + DAY_MS)
    val id = reminder.getString("id")
    val others = load(context, KEY_SNOOZED).filter { it.optString("id") != id }
    setAlarm(context, later, snoozed = true)
    save(context, KEY_SNOOZED, others + later)
  }

  /** A put-off reminder has been shown; it isn't waiting any more. */
  @Synchronized
  fun shownSnoozed(context: Context, reminder: JSONObject) {
    val id = reminder.getString("id")
    save(context, KEY_SNOOZED, load(context, KEY_SNOOZED).filter { it.optString("id") != id })
  }

  /** After a restart Android has forgotten the alarms: set the ones still to come. */
  @Synchronized
  fun restore(context: Context) {
    val now = System.currentTimeMillis()
    for (reminder in load(context, KEY_SCHEDULED)) {
      if (reminder.optLong("atMs") > now) setAlarm(context, reminder, snoozed = false)
    }
    for (reminder in load(context, KEY_SNOOZED)) {
      if (reminder.optLong("atMs") > now) setAlarm(context, reminder, snoozed = true)
    }
  }

  fun post(context: Context, reminder: JSONObject) {
    if (!canPost(context)) return
    ensureChannel(context)
    val id = notificationId(reminder)
    val body = reminder.optString("body")
    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(R.drawable.mirna_reminder_notification)
      .setColor(SERRA)
      .setContentTitle(reminder.optString("title"))
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setAutoCancel(true)
      .setShowWhen(true)
      .setWhen(System.currentTimeMillis())
    reminder.text("url").takeIf { it.isNotEmpty() }?.let { url ->
      builder.setContentIntent(openIntent(context, id, url, "content"))
    }
    val actions = reminder.optJSONArray("actions") ?: JSONArray()
    for (index in 0 until minOf(actions.length(), MAX_ACTIONS)) {
      val action = actions.optJSONObject(index) ?: continue
      val label = action.optString("label")
      val intent = when (action.optString("kind")) {
        "open" -> action.text("url").takeIf { it.isNotEmpty() }
          ?.let { openIntent(context, id, it, "action$index") }
        "tomorrow" -> broadcast(context, ACTION_TOMORROW, reminder, id, "tomorrow")
        "dismiss" -> broadcast(context, ACTION_DISMISS, reminder, id, "dismiss")
        else -> null
      } ?: continue
      builder.addAction(0, label, intent)
    }
    try {
      NotificationManagerCompat.from(context).notify(id, builder.build())
    } catch (error: SecurityException) {
      // Notifications were turned off in between.
    }
  }

  private fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(CHANNEL_ID, "Reviews", NotificationManager.IMPORTANCE_DEFAULT)
    channel.description = "Reminders to review a lesson, and warm-ups before class"
    manager.createNotificationChannel(channel)
  }

  /** Opens a link in the app through a screen that clears the notification first. */
  private fun openIntent(context: Context, id: Int, url: String, slot: String): PendingIntent {
    val intent = Intent(context, ReminderOpenActivity::class.java)
      .setData(Uri.parse("mirna-reminder:open/$id/$slot"))
      .putExtra(EXTRA_URL, url)
      .putExtra(EXTRA_NOTIFICATION, id)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return PendingIntent.getActivity(
      context,
      id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun broadcast(
    context: Context,
    action: String,
    reminder: JSONObject,
    id: Int,
    slot: String,
  ): PendingIntent {
    val intent = Intent(context, ReminderReceiver::class.java)
      .setAction(action)
      .setData(Uri.parse("mirna-reminder:$slot/$id"))
      .putExtra(EXTRA_REMINDER, reminder.toString())
      .putExtra(EXTRA_NOTIFICATION, id)
    return PendingIntent.getBroadcast(
      context,
      id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  /**
   * Each reminder has two alarms: one in a 10-minute window from its time,
   * and one allowed while the phone dozes, 10 minutes later (Android may
   * hold an inexact alarm up to an hour). Whichever goes off first posts it.
   */
  private val ALARM_KINDS = listOf("window", "idle")

  private fun alarmIntent(
    context: Context,
    reminder: JSONObject,
    snoozed: Boolean,
    kind: String,
  ): Intent {
    val key = (if (snoozed) "snoozed-" else "") + kind + "/" + Uri.encode(reminder.getString("id"))
    return Intent(context, ReminderReceiver::class.java)
      .setAction(ACTION_SHOW)
      .setData(Uri.parse("mirna-reminder:$key"))
      .putExtra(EXTRA_REMINDER, reminder.toString())
      .putExtra(EXTRA_SNOOZED, snoozed)
  }

  private fun setAlarm(context: Context, reminder: JSONObject, snoozed: Boolean) {
    val alarms = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
    val at = reminder.optLong("atMs")
    for (kind in ALARM_KINDS) {
      val pending = PendingIntent.getBroadcast(
        context,
        notificationId(reminder),
        alarmIntent(context, reminder, snoozed, kind),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
      // Neither needs the exact-alarm permission.
      if (kind == "window") {
        alarms.setWindow(AlarmManager.RTC_WAKEUP, at, WINDOW_MS, pending)
      } else {
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at + WINDOW_MS, pending)
      }
    }
  }

  private fun cancelAlarm(context: Context, reminder: JSONObject, snoozed: Boolean) {
    val alarms = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
    for (kind in ALARM_KINDS) {
      val pending = PendingIntent.getBroadcast(
        context,
        notificationId(reminder),
        alarmIntent(context, reminder, snoozed, kind),
        PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
      ) ?: continue
      alarms.cancel(pending)
      pending.cancel()
    }
  }

  /**
   * Whether this reminder (at this time) is to be posted now: false when its
   * other alarm has posted it already.
   */
  @Synchronized
  fun firstToGoOff(context: Context, reminder: JSONObject): Boolean {
    val key = reminder.optString("id") + "@" + reminder.optLong("atMs")
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val posted = (prefs.getString(KEY_POSTED, "") ?: "").split("\n").filter { it.isNotEmpty() }
    if (key in posted) return false
    prefs.edit().putString(KEY_POSTED, (posted + key).takeLast(POSTED_KEPT).joinToString("\n")).commit()
    return true
  }

  private fun load(context: Context, key: String): List<JSONObject> {
    val stored = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(key, null)
      ?: return emptyList()
    return try {
      val array = JSONArray(stored)
      (0 until array.length()).mapNotNull { array.optJSONObject(it) }
    } catch (error: Exception) {
      emptyList()
    }
  }

  private fun save(context: Context, key: String, reminders: List<JSONObject>) {
    val array = JSONArray()
    reminders.forEach { array.put(it) }
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit()
      .putString(key, array.toString())
      .commit()
  }

  /** A string field, or "" when missing or null (optString says "null"). */
  private fun JSONObject.text(key: String): String = if (isNull(key)) "" else optString(key)

  fun parse(json: String): List<JSONObject> {
    val array = JSONArray(json)
    return (0 until array.length()).mapNotNull { index ->
      array.optJSONObject(index)?.takeIf { it.optString("id").isNotEmpty() }
    }
  }
}
