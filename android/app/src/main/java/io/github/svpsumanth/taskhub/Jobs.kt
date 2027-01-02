package io.github.svpsumanth.taskhub

import android.app.Activity
import android.app.AlertDialog
import android.os.Handler
import android.os.Looper
import android.text.method.ScrollingMovementMethod
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject

/**
 * A job is a short list of commands the page wants to run in Termux: setting up SSH, or a
 * step the assistant proposes. Unlike the phone's saved actions, these commands come from the
 * page, so nothing runs until the user says yes in a dialog drawn here, outside the page.
 * The dialog leads with the plain description the page gave; the exact commands are one
 * press away, and are shown straight away when one of them looks risky.
 */
object Jobs {
    private const val MAX_STEPS = 8
    private const val MAX_COMMAND = 4000
    private var running = false

    private val HIDDEN_NAME = Regex("^[A-Z]{2,12}$")
    private val HIDDEN_VALUE = Regex("^[A-Za-z0-9_-]{8,100}$")

    /** [shown] is what the dialog prints; [run] is the same line with hidden values filled in. */
    private class Step(val title: String, val shown: String, val run: String, val timeout: Int, val interactive: Boolean)

    // Deleting, overwriting disks, running downloaded code, or changing who can log in.
    private val risky = Regex(
        """\brm\s+-[a-zA-Z]*[rf]|\bmkfs|\bdd\s+if=|\|\s*(ba|z)?sh\b|\bchmod\s+-R|\bchown\s+-R|>\s*/dev/(sd|nvme|mmcblk|block|disk)|authorized_keys|\bcurl\b.*\|\s*\w*sh|\bwget\b.*\|\s*\w*sh|\bshred\b|\bkill(all)?\s+-9""",
        RegexOption.IGNORE_CASE)

    fun run(activity: Activity, args: JSONObject, emit: (JSONObject) -> Unit, done: (JSONObject) -> Unit, fail: (String) -> Unit) {
        if (running) return fail("Something is already running. Wait for it to finish.")
        if (!Termux.installed(activity)) return fail("Install Termux first.")
        if (!Termux.permitted(activity)) return fail("TaskHub isn't allowed to run commands in Termux yet.")
        val title = args.optString("title").trim().take(140).ifEmpty { "Run commands in Termux" }
        val key = args.optString("key")
        val list = args.optJSONArray("steps") ?: JSONArray()
        if (list.length() == 0 || list.length() > MAX_STEPS) return fail("A job needs between 1 and $MAX_STEPS steps.")
        // A value the dialog should not spell out (the device password). The command names it
        // as {{NAME}}. Only letters, digits, _ and - are allowed, so a value can never add a
        // command of its own to the line it is put into.
        val hidden = HashMap<String, String>()
        args.optJSONObject("hidden")?.let { h ->
            for (name in h.keys()) {
                val value = h.optString(name)
                if (!HIDDEN_NAME.matches(name) || !HIDDEN_VALUE.matches(value)) return fail("A hidden value has a form the app doesn't accept.")
                hidden[name] = value
            }
        }
        val steps = (0 until list.length()).map {
            val o = list.getJSONObject(it)
            val run = o.optString("run")
            if (run.isBlank() || run.length > MAX_COMMAND) return fail("A step has no command, or one that is too long.")
            Step(o.optString("title").trim().take(200).ifEmpty { "Step ${it + 1}" }, run,
                hidden.entries.fold(run) { acc, (k, v) -> acc.replace("{{$k}}", v) },
                o.optInt("timeout", 120).coerceIn(5, 900), o.optBoolean("interactive"))
        }

        val warn = steps.any { risky.containsMatchIn(it.shown) }
        val plain = buildString {
            append(title).append("\n\n")
            steps.forEachIndexed { i, s -> append(i + 1).append(". ").append(s.title).append('\n') }
            if (steps.any { it.interactive }) append("\nTermux will open on screen for a step that needs you to type.\n")
            if (warn) append("\nOne of these commands deletes files, runs downloaded code or changes who can sign in. Read them before allowing.\n")
        }
        val full = buildString {
            append(plain).append("\nExactly what will run in Termux:\n")
            steps.forEachIndexed { i, s -> append('\n').append(i + 1).append(". ").append(s.shown).append('\n') }
            for (name in hidden.keys) append("\n{{").append(name).append("}} stands for a saved value the app fills in (your device password).\n")
        }
        val text = TextView(activity).apply {
            val pad = (20 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad / 2, pad, 0)
            textSize = 15f
            setTextIsSelectable(true)
            movementMethod = ScrollingMovementMethod()
            this.text = if (warn) full else plain
        }
        var answered = false
        val dialog = AlertDialog.Builder(activity)
            .setTitle("Allow TaskHub to do this?")
            .setView(text)
            .setPositiveButton("Allow") { _, _ -> answered = true; start(activity, key, steps, emit, done) }
            .setNegativeButton("Don't allow") { _, _ -> answered = true; done(JSONObject().put("allowed", false)) }
            .setNeutralButton(if (warn) "Hide commands" else "Show commands", null)
            .setOnDismissListener { if (!answered) done(JSONObject().put("allowed", false)) }
            .create()
        dialog.setCanceledOnTouchOutside(false)
        dialog.show()
        for (b in listOf(AlertDialog.BUTTON_POSITIVE, AlertDialog.BUTTON_NEGATIVE, AlertDialog.BUTTON_NEUTRAL)) dialog.getButton(b).isAllCaps = false
        // Set here, after show(), so pressing it swaps the text instead of closing the dialog.
        var showing = warn
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener { b ->
            showing = !showing
            text.text = if (showing) full else plain
            (b as TextView).text = if (showing) "Hide commands" else "Show commands"
        }
    }

    private fun start(activity: Activity, key: String, steps: List<Step>, emit: (JSONObject) -> Unit, done: (JSONObject) -> Unit) {
        running = true
        val results = JSONArray()
        fun next(i: Int) {
            if (i >= steps.size) { running = false; return done(JSONObject().put("allowed", true).put("ok", true).put("steps", results)) }
            val s = steps[i]
            emit(JSONObject().put("key", key).put("index", i).put("state", "running"))
            if (s.interactive) {
                // Termux can't bring itself to the front from the background on newer Android,
                // so this app, which is on screen, opens it.
                Handler(Looper.getMainLooper()).postDelayed({
                    try { activity.packageManager.getLaunchIntentForPackage(Termux.PACKAGE)?.let { activity.startActivity(it) } } catch (e: Exception) { /* the user can open it by hand */ }
                }, 700)
            }
            Termux.run(activity, s.run, s.timeout, s.interactive) { r ->
                results.put(r)
                emit(JSONObject().put("key", key).put("index", i).put("state", r.optString("status")).put("result", r))
                if (r.optString("status") == "ok") next(i + 1)
                else { running = false; done(JSONObject().put("allowed", true).put("ok", false).put("failedAt", i).put("steps", results)) }
            }
        }
        next(0)
    }
}
