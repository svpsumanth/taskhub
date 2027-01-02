package io.github.svpsumanth.taskhub

import android.content.Context
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject

/**
 * The buttons this phone offers. Each is one fixed command; the app (and the
 * assistant) can press a button and fill in its values, never send a command.
 */
object PhoneActions {
    private const val PREFS = "phone"
    private const val KEY = "actions"
    private const val DEFAULT_PATTERN = "^[^\\x00-\\x1f]{0,200}$"
    private val ID = Regex("^[a-z0-9][a-z0-9-]{0,39}$")
    private val PARAM = Regex("^[a-z][a-z0-9_]{0,15}$")

    private val defaults = """
        [
          {"id":"uptime","label":"Uptime","run":"uptime","safe":true,"timeout":20,"params":[]},
          {"id":"storage","label":"Free storage","run":"df -h /data | tail -n 1","safe":true,"timeout":20,"params":[]},
          {"id":"ping","label":"Ping a host","run":"ping -c 3 \"${'$'}P_HOST\"","safe":false,"timeout":30,
           "params":[{"name":"host","label":"Host","pattern":"^[A-Za-z0-9.-]{1,80}$","default":""}]}
        ]
    """.trimIndent()

    fun actions(ctx: Context): JSONArray {
        val saved = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
        return try { JSONArray(saved ?: defaults) } catch (e: Exception) { JSONArray(defaults) }
    }

    fun device(ctx: Context): JSONObject = JSONObject()
        .put("name", "This phone")
        .put("platform", "Android ${Build.VERSION.RELEASE} · Termux")
        .put("termux", JSONObject().put("installed", Termux.installed(ctx)).put("supported", Termux.supported(ctx))
            .put("permitted", Termux.permitted(ctx)).put("version", Termux.version(ctx)))
        .put("actions", actions(ctx))

    private fun validPattern(p: String): String =
        if (p.isBlank()) DEFAULT_PATTERN else try { Regex(p); p } catch (e: Exception) { DEFAULT_PATTERN }

    /** Checks and stores the list the editor sent. Throws with a readable message. */
    fun save(ctx: Context, raw: JSONArray) {
        val clean = JSONArray()
        val seen = HashSet<String>()
        require(raw.length() <= 40) { "That is too many actions." }
        for (i in 0 until raw.length()) {
            val a = raw.getJSONObject(i)
            val id = a.optString("id")
            val label = a.optString("label").trim()
            val run = a.optString("run").trim()
            require(ID.matches(id) && seen.add(id)) { "\"$label\" has a name the app can't use." }
            require(label.isNotEmpty() && label.length <= 60) { "Every action needs a short name." }
            require(run.isNotEmpty() && run.length <= 2000) { "\"$label\" needs a command." }
            val params = JSONArray()
            val inParams = a.optJSONArray("params") ?: JSONArray()
            for (j in 0 until inParams.length()) {
                val p = inParams.getJSONObject(j)
                val name = p.optString("name")
                require(PARAM.matches(name)) { "\"$label\": value names can only use letters, digits and _." }
                params.put(JSONObject()
                    .put("name", name)
                    .put("label", p.optString("label").ifBlank { name }.take(40))
                    .put("pattern", p.optString("pattern").also {
                        require(it.length <= 200 && runCatching { Regex(it) }.isSuccess) { "\"$label\": the allowed pattern for $name isn't a valid pattern." }
                    }.ifBlank { DEFAULT_PATTERN })
                    .put("default", p.optString("default").take(200)))
            }
            clean.put(JSONObject()
                .put("id", id).put("label", label).put("run", run)
                .put("safe", a.optBoolean("safe", false))
                .put("timeout", a.optInt("timeout", 60).coerceIn(1, 3600))
                .put("params", params))
        }
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, clean.toString()).apply()
    }

    private fun quote(v: String) = "'" + v.replace("'", "'\\''") + "'"

    fun run(ctx: Context, id: String, given: JSONObject, done: (JSONObject) -> Unit) {
        val all = actions(ctx)
        val action = (0 until all.length()).map { all.getJSONObject(it) }.firstOrNull { it.optString("id") == id }
            ?: return done(Termux.result("rejected", null, "", "This phone has no such action."))
        val script = StringBuilder()
        val params = action.optJSONArray("params") ?: JSONArray()
        for (i in 0 until params.length()) {
            val p = params.getJSONObject(i)
            val name = p.getString("name")
            val value = if (given.has(name)) given.optString(name) else p.optString("default")
            val ok = !value.contains('\n') && !value.contains('\r') &&
                try { Regex(validPattern(p.optString("pattern"))).matches(value) } catch (e: Exception) { false }
            if (!ok) return done(Termux.result("rejected", null, "",
                if (value.isEmpty()) "${p.optString("label", name)} is needed." else "\"${value.take(60)}\" isn't allowed for ${p.optString("label", name)}."))
            // Values reach the command as environment variables, never as command text.
            script.append("export P_").append(name.uppercase()).append('=').append(quote(value)).append("; ")
        }
        script.append(action.getString("run"))
        Termux.run(ctx, script.toString(), action.optInt("timeout", 60), done = done)
    }
}
