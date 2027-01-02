package io.github.svpsumanth.taskhub

import android.annotation.SuppressLint
import android.app.Activity
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.UUID

/** The AI sites the user can sign in to inside the app. */
object Connectors {
    class Service(val id: String, val label: String, val start: String, val origin: String, val cookie: String, val cookieDomain: String, private val chat: Regex) {
        /** True while the address is one conversation, not the home page or a sign-in page. */
        fun isChat(url: String) = url.startsWith(origin) && chat.containsMatchIn(url.removePrefix(origin))
    }

    val all = listOf(
        Service("claude", "Claude", "https://claude.ai/", "https://claude.ai", "sessionKey", "claude.ai", Regex("^/chat/[A-Za-z0-9-]{8,}")),
        Service("chatgpt", "ChatGPT", "https://chatgpt.com/", "https://chatgpt.com", "__Secure-next-auth.session-token", "chatgpt.com", Regex("^/(c|g/[^/]+/c)/[A-Za-z0-9-]{8,}")),
        Service("gemini", "Gemini", "https://gemini.google.com/app", "https://gemini.google.com", "__Secure-1PSID", "google.com", Regex("^/app/[A-Za-z0-9]{8,}")),
    )

    fun find(id: String) = all.firstOrNull { it.id == id }

    /** Signed in means the site's session cookie is present in this app. */
    fun status(): JSONObject {
        val cookies = CookieManager.getInstance()
        val out = JSONObject()
        for (s in all) out.put(s.id, (cookies.getCookie(s.origin) ?: "").contains(s.cookie))
        return out
    }

    /** Forgets the site's cookies and stored data in this app only. */
    fun signOut(s: Service, done: () -> Unit) {
        val cookies = CookieManager.getInstance()
        val names = (cookies.getCookie(s.origin) ?: "").split(';').map { it.substringBefore('=').trim() }.filter { it.isNotEmpty() }
        val host = Uri.parse(s.origin).host.orEmpty()
        for (name in names) {
            for (domain in listOf("", "; Domain=$host", "; Domain=.$host", "; Domain=.${s.cookieDomain}")) {
                cookies.setCookie(s.origin, "$name=; Max-Age=0; Path=/$domain")
            }
        }
        cookies.flush()
        WebStorage.getInstance().deleteOrigin(s.origin)
        done()
    }

    // The sites' own private pages for listing and reading chats. These are
    // not a public interface: they can change, and then these stop working.
    private val scripts = mapOf(
        "claude.list" to """
            const orgs = await (await fetch('/api/organizations')).json();
            if (!Array.isArray(orgs) || !orgs.length) throw new Error('not signed in');
            const org = (orgs.find(o => (o.capabilities || []).includes('chat')) || orgs[0]).uuid;
            const r = await fetch('/api/organizations/' + org + '/chat_conversations?limit=40');
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return JSON.stringify((await r.json()).map(c => ({ id: c.uuid, title: c.name || 'Untitled', when: c.updated_at })));
        """,
        "claude.get" to """
            const orgs = await (await fetch('/api/organizations')).json();
            if (!Array.isArray(orgs) || !orgs.length) throw new Error('not signed in');
            const org = (orgs.find(o => (o.capabilities || []).includes('chat')) || orgs[0]).uuid;
            const r = await fetch('/api/organizations/' + org + '/chat_conversations/ID?tree=True&rendering_mode=messages&render_all_tools=true');
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return await r.text();
        """,
        "chatgpt.list" to """
            const s = await (await fetch('/api/auth/session')).json();
            if (!s.accessToken) throw new Error('not signed in');
            const r = await fetch('/backend-api/conversations?offset=0&limit=40&order=updated', { headers: { Authorization: 'Bearer ' + s.accessToken } });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return JSON.stringify(((await r.json()).items || []).map(c => ({ id: c.id, title: c.title || 'Untitled', when: c.update_time })));
        """,
        "chatgpt.get" to """
            const s = await (await fetch('/api/auth/session')).json();
            if (!s.accessToken) throw new Error('not signed in');
            const r = await fetch('/backend-api/conversation/ID', { headers: { Authorization: 'Bearer ' + s.accessToken } });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return await r.text();
        """,
    )
    private fun explain(s: Service, error: String): String = when {
        error == "not signed in" || error == "HTTP 401" || error == "HTTP 403" ->
            "${s.label} wants you to sign in again. Press Open, sign in, then try once more."
        else -> "${s.label} didn't answer the way the app expects (${error.take(80)}). Open the chat and use \"Pull tasks from this chat\" instead."
    }

    private val CHAT_ID = Regex("^[A-Za-z0-9-]{8,80}$")

    /**
     * Opens the site in a WebView that is never shown, so the request carries
     * the user's own session, and runs one of the scripts above in it.
     */
    @SuppressLint("SetJavaScriptEnabled")
    fun fetch(activity: Activity, s: Service, what: String, chatId: String?, done: (String?, String?) -> Unit) {
        val body = scripts["${s.id}.$what"] ?: return done(null, "${s.label} can't be listed from here.")
        if (chatId != null && !CHAT_ID.matches(chatId)) return done(null, "That chat can't be opened.")
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return done(null, "This phone's WebView is too old.")

        val nonce = UUID.randomUUID().toString()
        val script = "(async () => { try { const data = await (async () => {" + body.replace("ID", chatId ?: "") +
            "})(); TaskHubFetch.postMessage(JSON.stringify({ nonce: '$nonce', ok: true, data })); } catch (e) { " +
            "TaskHubFetch.postMessage(JSON.stringify({ nonce: '$nonce', ok: false, error: String((e && e.message) || e) })); } })()"
        val web = WebView(activity)
        val main = Handler(Looper.getMainLooper())
        var finished = false
        fun finish(data: String?, error: String?) {
            if (finished) return
            finished = true
            main.removeCallbacksAndMessages(nonce)
            web.stopLoading()
            web.destroy()
            done(data, error)
        }
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        WebViewCompat.addWebMessageListener(web, "TaskHubFetch", setOf(s.origin)) { _, message, _, isMainFrame, _ ->
            if (!isMainFrame) return@addWebMessageListener
            val m = try { JSONObject(message.data ?: "") } catch (e: Exception) { return@addWebMessageListener }
            if (m.optString("nonce") != nonce) return@addWebMessageListener
            if (m.optBoolean("ok")) finish(m.optString("data"), null) else finish(null, explain(s, m.optString("error")))
        }
        var started = false
        web.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                if (started || !url.startsWith(s.origin)) return
                started = true
                view.evaluateJavascript(script, null)
            }
        }
        main.postAtTime({ finish(null, "${s.label} took too long to answer.") }, nonce, android.os.SystemClock.uptimeMillis() + 30_000)
        web.loadUrl(s.start)
    }
}
