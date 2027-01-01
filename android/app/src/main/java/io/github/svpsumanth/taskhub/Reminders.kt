package io.github.svpsumanth.taskhub

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONArray
import java.time.Duration
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.util.concurrent.TimeUnit

/** A morning notification listing what is due, from the list the page last sent. */
object Reminders {
    private const val PREFS = "reminders"
    private const val CHANNEL = "due"
    private const val WORK = "due-today"
    private const val HOUR = 8

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun setTasks(ctx: Context, tasks: JSONArray) = prefs(ctx).edit().putString("tasks", tasks.toString()).apply()
    fun enabled(ctx: Context) = prefs(ctx).getBoolean("enabled", false)
    fun allowed(ctx: Context) = NotificationManagerCompat.from(ctx).areNotificationsEnabled()

    fun enable(ctx: Context, on: Boolean) {
        prefs(ctx).edit().putBoolean("enabled", on).apply()
        val work = WorkManager.getInstance(ctx)
        if (!on) { work.cancelUniqueWork(WORK); return }
        val now = LocalDateTime.now()
        var next = now.toLocalDate().atTime(LocalTime.of(HOUR, 0))
        if (!next.isAfter(now)) next = next.plusDays(1)
        val request = PeriodicWorkRequestBuilder<ReminderWorker>(24, TimeUnit.HOURS)
            .setInitialDelay(Duration.between(now, next).toMillis(), TimeUnit.MILLISECONDS)
            .build()
        work.enqueueUniquePeriodicWork(WORK, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    /** Shows the notification now. Returns how many tasks it listed. */
    fun show(ctx: Context): Int {
        if (!allowed(ctx)) return 0
        val today = LocalDate.now().toString()
        val all = try { JSONArray(prefs(ctx).getString("tasks", "[]")) } catch (e: Exception) { JSONArray() }
        val due = (0 until all.length()).map { all.getJSONObject(it) }
            .filter { it.optString("due").isNotEmpty() && it.optString("due") <= today }
            .sortedBy { it.optString("due") }
        if (due.isEmpty()) return 0

        val manager = ctx.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, ctx.getString(R.string.channel_due), NotificationManager.IMPORTANCE_DEFAULT))
        val overdue = due.count { it.optString("due") < today }
        val title = if (due.size == 1) "1 task due today" else "${due.size} tasks due today"
        val style = NotificationCompat.InboxStyle()
        due.take(6).forEach { style.addLine(it.optString("title")) }
        if (due.size > 6) style.setSummaryText("and ${due.size - 6} more")
        val open = PendingIntent.getActivity(ctx, 0,
            Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val note = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_check)
            .setContentTitle(title)
            .setContentText(if (overdue > 0) "$overdue overdue. ${due.first().optString("title")}" else due.first().optString("title"))
            .setStyle(style)
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        try { NotificationManagerCompat.from(ctx).notify(1, note) } catch (e: SecurityException) { return 0 }
        return due.size
    }
}

class ReminderWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        if (Reminders.enabled(applicationContext)) Reminders.show(applicationContext)
        return Result.success()
    }
}
