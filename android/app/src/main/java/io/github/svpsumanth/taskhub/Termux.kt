package io.github.svpsumanth.taskhub

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/** Hands one command to Termux and reports what came back. */
object Termux {
    const val PACKAGE = "com.termux"
    const val PERMISSION = "com.termux.permission.RUN_COMMAND"
    private const val BASH = "/data/data/com.termux/files/usr/bin/bash"
    private const val HOME = "/data/data/com.termux/files/home"
    private const val KEEP_OUTPUT = 8000

    private val waiting = ConcurrentHashMap<Int, (JSONObject) -> Unit>()
    private val nextId = AtomicInteger((System.currentTimeMillis() % 100000).toInt())
    private val main = Handler(Looper.getMainLooper())

    fun installed(ctx: Context): Boolean = try {
        ctx.packageManager.getPackageInfo(PACKAGE, 0)
        true
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    /**
     * True when the installed Termux lets other apps run commands. The build on
     * Google Play has neither the permission nor the service, so Android has
     * nothing to ask the user about and nothing to show in Settings.
     */
    fun supported(ctx: Context): Boolean = try {
        ctx.packageManager.getPermissionInfo(PERMISSION, 0).packageName == PACKAGE
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    fun version(ctx: Context): String = try {
        ctx.packageManager.getPackageInfo(PACKAGE, 0).versionName.orEmpty()
    } catch (e: PackageManager.NameNotFoundException) {
        ""
    }

    fun permitted(ctx: Context): Boolean =
        ctx.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED

    fun result(status: String, exit: Int?, output: String, reason: String): JSONObject = JSONObject()
        .put("status", status)
        .put("exit_code", exit ?: JSONObject.NULL)
        // The end of long output is the useful part (totals, errors, the last lines of a log).
        .put("output", if (output.length > KEEP_OUTPUT) "… earlier output not shown …\n" + output.takeLast(KEEP_OUTPUT) else output)
        .put("reason", reason)
        .put("finished", Instant.now().toString())

    /**
     * Runs [script] with bash in Termux, stopping it after [timeoutSec].
     * With [interactive], Termux opens a terminal on screen for it instead, so the user can
     * type there (a server's password, for example); the answer comes when that terminal ends.
     */
    fun run(ctx: Context, script: String, timeoutSec: Int, interactive: Boolean = false, done: (JSONObject) -> Unit) {
        if (!installed(ctx)) return done(result("failed", null, "", "Termux isn't installed."))
        if (!permitted(ctx)) return done(result("failed", null, "", "TaskHub isn't allowed to run commands in Termux yet."))

        val id = nextId.incrementAndGet()
        val back = Intent(ctx, TermuxResultReceiver::class.java).putExtra("exec", id)
        val flags = PendingIntent.FLAG_ONE_SHOT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
        val pending = PendingIntent.getBroadcast(ctx, id, back, flags)
        val intent = Intent("com.termux.RUN_COMMAND")
            .setClassName(PACKAGE, "com.termux.app.RunCommandService")
            .putExtra("com.termux.RUN_COMMAND_PATH", BASH)
            // `timeout` ends the command if it runs too long (exit code 124).
            .putExtra("com.termux.RUN_COMMAND_ARGUMENTS",
                // --foreground lets the command read what the user types in the terminal.
                if (interactive) arrayOf("-c", "timeout --foreground \"\$0\" bash -c \"\$1\"", timeoutSec.toString(), script)
                else arrayOf("-c", "timeout \"\$0\" bash -c \"\$1\"", timeoutSec.toString(), script))
            .putExtra("com.termux.RUN_COMMAND_WORKDIR", HOME)
            .putExtra("com.termux.RUN_COMMAND_BACKGROUND", !interactive)
            .putExtra("com.termux.RUN_COMMAND_SESSION_ACTION", "0")
            .putExtra("com.termux.RUN_COMMAND_PENDING_INTENT", pending)

        waiting[id] = done
        try {
            // Termux is usually closed when an action is pressed. A plain startService is refused
            // for an app that isn't running; Termux's service goes to the foreground by itself.
            ctx.startForegroundService(intent)
        } catch (e: Exception) {
            waiting.remove(id)
            return done(result("failed", null, "", "Couldn't start Termux. Open Termux once, then try again. (${e.javaClass.simpleName})"))
        }
        main.postDelayed({
            waiting.remove(id)?.invoke(result("no-response", null, "",
                "Termux didn't answer. Open Termux once, and check that allow-external-apps is turned on."))
        }, (timeoutSec + 15) * 1000L)
    }

    internal fun finished(intent: Intent) {
        val done = waiting.remove(intent.getIntExtra("exec", -1)) ?: return
        val b = intent.getBundleExtra("result")
        val res = if (b == null) {
            result("failed", null, "", "Termux sent back nothing.")
        } else {
            val out = listOf(b.getString("stdout").orEmpty(), b.getString("stderr").orEmpty())
                .filter { it.isNotBlank() }.joinToString("\n").trim()
            val err = b.getInt("err", Activity.RESULT_OK)
            val exit = if (b.containsKey("exitCode")) b.getInt("exitCode") else null
            when {
                err != Activity.RESULT_OK -> result("failed", exit, out, refusal(b.getString("errmsg").orEmpty()))
                exit == 0 -> result("ok", 0, out, "")
                exit == 124 -> result("timeout", exit, out, "")
                else -> result("failed", exit, out, "")
            }
        }
        main.post { done(res) }
    }
}

/** Termux explains a refusal in several marked-up lines. Keeps the sentence that says why. */
private fun refusal(message: String): String {
    if (message.contains("allow-external-apps")) {
        return "Termux isn't set to take commands from other apps yet. Paste the one-line setting into Termux, then try again."
    }
    val why = message.lineSequence().map { it.replace("`", "").trim() }
        .filter { it.isNotEmpty() && !it.startsWith("Error Code") && !it.startsWith("Error Message") }
        .joinToString(" ").take(300)
    return why.ifBlank { "Termux refused the command." }
}

class TermuxResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = Termux.finished(intent)
}
