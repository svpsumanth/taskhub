package io.github.svpsumanth.taskhub

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Typeface
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * A plain browser screen for one AI site. The user signs in there themself;
 * the session stays in this app. "Pull tasks from this chat" hands the text
 * of the page on screen back to the hub. The site never sees the hub, and the
 * hub's link to the phone does not exist in this screen.
 */
class ConnectorActivity : ComponentActivity() {
    private lateinit var web: WebView

    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val service = Connectors.find(intent.getStringExtra("service").orEmpty()) ?: return finish()

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(getColor(R.color.page))
        }
        ViewCompat.setOnApplyWindowInsetsListener(column) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(6), dp(6), dp(6))
        }
        // Two uses of this screen. Signing in: nothing but the site, and the screen closes by
        // itself once the site's session exists. Browsing chats: the pull button appears
        // only while a chat is open, so it can never be pressed on a sign-in page.
        val signingIn = !Connectors.status().optBoolean(service.id)
        val title = TextView(this).apply {
            text = if (signingIn) "Sign in to ${service.label}" else service.label
            setTextColor(getColor(R.color.ink))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            typeface = Typeface.DEFAULT_BOLD
        }
        val close = Button(this, null, android.R.attr.borderlessButtonStyle).apply {
            text = if (signingIn) "Cancel" else "Done"
            isAllCaps = false
            setTextColor(getColor(R.color.accent))
            setOnClickListener { finish() }
        }
        bar.addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        bar.addView(close)

        val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progressTintList = ColorStateList.valueOf(getColor(R.color.accent))
        }

        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            setSupportMultipleWindows(false)
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        val hint = TextView(this).apply {
            text = if (signingIn) "Sign in the way you usually do. This closes by itself when you are in. If \"Continue with Google\" is refused here, use the email option."
                   else "Open a chat to pull tasks from it."
            setTextColor(getColor(R.color.ink))
            alpha = 0.7f
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setPadding(dp(16), dp(8), dp(16), dp(10))
        }
        val pull = Button(this).apply {
            text = "Pull tasks from this chat"
            isAllCaps = false
            setTextColor(0xFFFFFFFF.toInt())
            backgroundTintList = ColorStateList.valueOf(getColor(R.color.accent))
            visibility = View.GONE
            setOnClickListener { pullPage() }
        }
        // Called whenever the page or its address changes.
        fun look(url: String?) {
            if (signingIn) {
                if (!isFinishing && Connectors.status().optBoolean(service.id)) {
                    CookieManager.getInstance().flush()
                    Toast.makeText(this, "Signed in to ${service.label}", Toast.LENGTH_SHORT).show()
                    setResult(Activity.RESULT_CANCELED)
                    finish()
                }
                return
            }
            val onChat = service.isChat(url.orEmpty())
            pull.visibility = if (onChat) View.VISIBLE else View.GONE
            hint.visibility = if (onChat) View.GONE else View.VISIBLE
        }
        web.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) { progress.visibility = View.VISIBLE }
            override fun onPageFinished(view: WebView, url: String) {
                progress.visibility = View.INVISIBLE
                CookieManager.getInstance().flush()
                look(url)
            }
            // These sites change pages without loading a new one; this still hears about it.
            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) { look(url) }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) { progress.progress = newProgress }
        }

        column.addView(bar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        column.addView(progress, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3)))
        column.addView(web, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        column.addView(hint, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        column.addView(pull, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            setMargins(dp(12), dp(6), dp(12), dp(8))
        })
        setContentView(column)

        onBackPressedDispatcher.addCallback(this) { if (web.canGoBack()) web.goBack() else finish() }

        if (signingIn) {
            val tick = object : Runnable {
                override fun run() { if (!isFinishing && !isDestroyed) { look(web.url); web.postDelayed(this, 2000) } }
            }
            web.postDelayed(tick, 2000)
        }

        if (savedInstanceState == null) web.loadUrl(intent.getStringExtra("url") ?: service.start)
        else web.restoreState(savedInstanceState)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::web.isInitialized) web.saveState(outState)
    }

    override fun onDestroy() {
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    /** Reads the text of the page on screen and returns it to the hub. */
    private fun pullPage() {
        val js = "(function(){var m=document.querySelector('main')||document.body;" +
            "return JSON.stringify({title:document.title,url:location.href,text:(m&&m.innerText||'').slice(0,$MAX_TEXT)});})()"
        web.evaluateJavascript(js) { raw ->
            val page = try { JSONObject(JSONArray("[$raw]").getString(0)) } catch (e: Exception) { null }
            val text = page?.optString("text").orEmpty().trim()
            if (text.length < 20) {
                Toast.makeText(this, "Open a chat first. This page has no text to read.", Toast.LENGTH_LONG).show()
                return@evaluateJavascript
            }
            setResult(Activity.RESULT_OK, Intent()
                .putExtra("title", page!!.optString("title"))
                .putExtra("url", page.optString("url"))
                .putExtra("text", text))
            finish()
        }
    }

    companion object {
        // Kept well under Android's limit for data passed between screens.
        private const val MAX_TEXT = 60000
    }
}
