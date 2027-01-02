package io.github.svpsumanth.taskhub

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.speech.RecognizerIntent
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.ClearTokenRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.Scope
import org.json.JSONObject
import java.security.MessageDigest

/**
 * The whole app is one screen: a WebView showing the same hub as the website,
 * bundled inside the app, plus a small set of things only a phone app can do
 * (Termux, sign-in screens, notifications, share, dictation). The page asks
 * for those through JSON messages; see native.js on the web side.
 */
class MainActivity : ComponentActivity() {
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private var reply: JavaScriptReplyProxy? = null
    private var pendingShare: JSONObject? = null
    private var onResult: ((ActivityResult) -> Unit)? = null
    private var onPermission: ((Boolean) -> Unit)? = null
    private var onGoogle: ((ActivityResult) -> Unit)? = null

    private val launcher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val cb = onResult; onResult = null; cb?.invoke(r)
    }
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val cb = onPermission; onPermission = null; cb?.invoke(granted)
    }
    private val googleConsent = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { r ->
        val cb = onGoogle; onGoogle = null; cb?.invoke(r)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        root = FrameLayout(this)
        root.setBackgroundColor(getColor(R.color.page))
        web = WebView(this)
        web.setBackgroundColor(Color.TRANSPARENT)
        root.addView(web, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setContentView(root)
        // Keep the page clear of the status bar, the navigation bar and the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false)
        }
        if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true)

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assets.shouldInterceptRequest(request.url)

            // Only the bundled hub runs in here. Every other link opens in the browser.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == APP_HOST) return false
                openExternal(request.url)
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
                onResult = { r -> callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data)) }
                try {
                    launcher.launch(Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"))
                } catch (e: ActivityNotFoundException) {
                    onResult = null
                    callback.onReceiveValue(null)
                }
                return true
            }
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "TaskHubNative", setOf(APP_ORIGIN)) { _, message, _, isMainFrame, proxy ->
                if (!isMainFrame) return@addWebMessageListener
                reply = proxy
                val m = try { JSONObject(message.data ?: "") } catch (e: Exception) { return@addWebMessageListener }
                val id = m.optInt("id")
                try {
                    handle(id, m.optString("method"), m.optJSONObject("args") ?: JSONObject())
                } catch (e: Exception) {
                    fail(id, e.message ?: "Something went wrong in the app.")
                }
            }
        }

        onBackPressedDispatcher.addCallback(this) {
            web.evaluateJavascript("(window.__taskhubBack && window.__taskhubBack()) ? 1 : 0") { handled ->
                if (handled != "1") moveTaskToBack(true)
            }
        }

        takeShare(intent)
        if (savedInstanceState == null) web.loadUrl("$APP_ORIGIN/assets/web/index.html")
        else web.restoreState(savedInstanceState)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        takeShare(intent)
    }

    override fun onResume() {
        super.onResume()
        emit("resume", JSONObject())
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }

    // ---------- messages ----------
    private fun ok(id: Int, result: JSONObject = JSONObject()) = post(JSONObject().put("id", id).put("result", result))
    private fun fail(id: Int, error: String) = post(JSONObject().put("id", id).put("error", error))
    private fun emit(event: String, data: JSONObject) = post(JSONObject().put("event", event).put("data", data))
    private fun post(m: JSONObject) = runOnUiThread {
        try { reply?.postMessage(m.toString()) } catch (e: Exception) { /* the page went away */ }
    }

    private fun handle(id: Int, method: String, args: JSONObject) {
        when (method) {
            "ready" -> {
                val info = JSONObject()
                    .put("package", packageName)
                    .put("sha1", signingSha1())
                    .put("reminders", Reminders.enabled(this))
                pendingShare?.let { info.put("share", it) }
                pendingShare = null
                ok(id, info)
            }
            "copy" -> {
                getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("TaskHub", args.optString("text")))
                ok(id)
            }
            "openUrl" -> { openExternal(Uri.parse(args.optString("url"))); ok(id) }
            "ui.theme" -> {
                val dark = args.optBoolean("dark")
                root.setBackgroundColor(Color.parseColor(if (dark) "#161616" else "#FFFFFF"))
                WindowCompat.getInsetsController(window, root).apply {
                    isAppearanceLightStatusBars = !dark
                    isAppearanceLightNavigationBars = !dark
                }
                ok(id)
            }
            "saveFile" -> saveFile(id, args)
            "dictate" -> dictate(id)

            "phone.device" -> ok(id, PhoneActions.device(this))
            "phone.saveActions" -> {
                PhoneActions.save(this, args.getJSONArray("actions"))
                ok(id, PhoneActions.device(this))
            }
            "phone.grant" -> {
                if (!Termux.installed(this)) return fail(id, "Install Termux first.")
                if (!Termux.supported(this)) return fail(id, "This version of Termux can't take commands from other apps.")
                onPermission = { granted ->
                    // After two refusals Android stops asking, and the only way left is its own
                    // settings page. "blocked" tells the page to offer a button that opens it.
                    ok(id, JSONObject().put("granted", granted)
                        .put("blocked", !granted && !shouldShowRequestPermissionRationale(Termux.PERMISSION)))
                }
                permission.launch(Termux.PERMISSION)
            }
            "phone.appSettings" -> {
                try {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
                    ok(id)
                } catch (e: ActivityNotFoundException) {
                    fail(id, "Open Settings, then Apps, then TaskHub, by hand.")
                }
            }
            "phone.openTermux" -> {
                val launch = packageManager.getLaunchIntentForPackage(Termux.PACKAGE) ?: return fail(id, "Termux isn't installed.")
                startActivity(launch)
                ok(id)
            }
            // Commands that come from the page. Jobs shows its own Allow dialog first.
            "phone.job" -> Jobs.run(this, args, { emit("job", it) }, { ok(id, it) }, { fail(id, it) })
            "phone.run" -> PhoneActions.run(this, args.optString("id"), args.optJSONObject("params") ?: JSONObject()) { ok(id, it) }

            "connector.status" -> ok(id, Connectors.status())
            "connector.open" -> {
                val s = Connectors.find(args.optString("service")) ?: return fail(id, "Unknown service.")
                onResult = { r ->
                    val d = r.data
                    if (r.resultCode == Activity.RESULT_OK && d != null) {
                        emit("chat", JSONObject()
                            .put("service", s.label)
                            .put("title", d.getStringExtra("title").orEmpty())
                            .put("url", d.getStringExtra("url").orEmpty())
                            .put("text", d.getStringExtra("text").orEmpty()))
                    }
                }
                launcher.launch(Intent(this, ConnectorActivity::class.java).putExtra("service", s.id))
                ok(id)
            }
            "connector.signOut" -> {
                val s = Connectors.find(args.optString("service")) ?: return fail(id, "Unknown service.")
                Connectors.signOut(s) { ok(id) }
            }
            "connector.list", "connector.fetch" -> {
                val s = Connectors.find(args.optString("service")) ?: return fail(id, "Unknown service.")
                val listing = method == "connector.list"
                Connectors.fetch(this, s, if (listing) "list" else "get", if (listing) null else args.optString("id")) { data, error ->
                    when {
                        data == null -> fail(id, error ?: "Couldn't read ${s.label}.")
                        data.length > 4_000_000 -> fail(id, "That chat is too long to open here.")
                        listing -> try { ok(id, JSONObject().put("items", org.json.JSONArray(data))) } catch (e: Exception) { fail(id, "${s.label} sent something unexpected.") }
                        else -> ok(id, JSONObject().put("json", data))
                    }
                }
            }

            "google.token" -> googleToken(id, args)
            "google.clearToken", "google.signOut" -> {
                val token = args.optString("token")
                if (token.isEmpty()) return ok(id)
                Identity.getAuthorizationClient(this).clearToken(ClearTokenRequest.builder().setToken(token).build())
                    .addOnCompleteListener { ok(id) }
            }

            "reminders.set" -> { Reminders.setTasks(this, args.optJSONArray("tasks") ?: org.json.JSONArray()); ok(id) }
            "reminders.enable" -> {
                val on = args.optBoolean("on")
                val finish = {
                    val allowed = Reminders.allowed(this)
                    Reminders.enable(this, on && allowed)
                    ok(id, JSONObject().put("enabled", on && allowed).put("allowed", allowed))
                }
                if (on && Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    onPermission = { finish() }
                    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                } else finish()
            }
            "reminders.test" -> {
                val finish = { ok(id, JSONObject().put("allowed", Reminders.allowed(this)).put("shown", Reminders.show(this))) }
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    onPermission = { finish() }
                    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                } else finish()
            }
            else -> fail(id, "The app doesn't know how to do that.")
        }
    }

    // ---------- the individual jobs ----------
    private fun openExternal(url: Uri) {
        if (url.scheme != "https" && url.scheme != "http" && url.scheme != "mailto") return
        try { startActivity(Intent(Intent.ACTION_VIEW, url)) } catch (e: ActivityNotFoundException) { /* no browser */ }
    }

    private fun takeShare(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val text = intent.getStringExtra(Intent.EXTRA_TEXT).orEmpty()
        if (text.isBlank()) return
        val share = JSONObject().put("text", text.take(100_000)).put("title", intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty())
        intent.action = Intent.ACTION_MAIN // so a rotation doesn't share it twice
        if (reply != null) emit("share", share) else pendingShare = share
    }

    private fun saveFile(id: Int, args: JSONObject) {
        onResult = { r ->
            val uri = r.data?.data
            if (r.resultCode != Activity.RESULT_OK || uri == null) ok(id, JSONObject().put("saved", false))
            else try {
                contentResolver.openOutputStream(uri)!!.use { it.write(args.optString("text").toByteArray()) }
                ok(id, JSONObject().put("saved", true))
            } catch (e: Exception) { fail(id, "Couldn't save the file.") }
        }
        try {
            launcher.launch(Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(args.optString("mime", "text/plain"))
                .putExtra(Intent.EXTRA_TITLE, args.optString("name", "taskhub.txt")))
        } catch (e: ActivityNotFoundException) {
            onResult = null
            fail(id, "This phone has no file picker to choose where to save.")
        }
    }

    private fun dictate(id: Int) {
        onResult = { r ->
            val heard = r.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull().orEmpty()
            ok(id, JSONObject().put("text", heard))
        }
        try {
            launcher.launch(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM))
        } catch (e: ActivityNotFoundException) {
            onResult = null
            fail(id, "This phone has no speech recognizer.")
        }
    }

    /** A Google access token for the account on this phone, with Google's own consent screen. */
    private fun googleToken(id: Int, args: JSONObject) {
        val names = args.optJSONArray("scopes") ?: org.json.JSONArray()
        val scopes = (0 until names.length()).map { Scope(names.getString(it)) }
        val client = Identity.getAuthorizationClient(this)
        client.authorize(AuthorizationRequest.builder().setRequestedScopes(scopes).build())
            .addOnSuccessListener { result ->
                val consent = result.pendingIntent
                if (result.hasResolution() && consent != null) {
                    onGoogle = { r ->
                        try {
                            val token = client.getAuthorizationResultFromIntent(r.data).accessToken
                            if (token.isNullOrEmpty()) fail(id, "Google sign-in was cancelled.") else ok(id, JSONObject().put("token", token))
                        } catch (e: ApiException) { fail(id, googleError(e)) }
                    }
                    googleConsent.launch(IntentSenderRequest.Builder(consent.intentSender).build())
                } else {
                    val token = result.accessToken
                    if (token.isNullOrEmpty()) fail(id, "Google didn't return a sign-in.") else ok(id, JSONObject().put("token", token))
                }
            }
            .addOnFailureListener { e -> fail(id, if (e is ApiException) googleError(e) else "Google sign-in isn't available on this phone.") }
    }

    private fun googleError(e: ApiException): String = when (e.statusCode) {
        10 -> "Google doesn't know this app yet. Finish the one-time setup in Settings; the package name and SHA-1 must match exactly."
        7 -> "Couldn't reach Google. Check your connection."
        16, 12501 -> "Google sign-in was cancelled."
        17, 1, 2, 3, 9 -> "This phone has no working Google Play services, so Google sign-in can't run here. Use a Gemini key instead."
        else -> "Google refused the sign-in (code ${e.statusCode})."
    }

    /** The fingerprint Google asks for when registering an Android app. */
    private fun signingSha1(): String = try {
        @Suppress("DEPRECATION")
        val signers = if (Build.VERSION.SDK_INT >= 28) {
            packageManager.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo?.apkContentsSigners
        } else {
            packageManager.getPackageInfo(packageName, PackageManager.GET_SIGNATURES).signatures
        }
        MessageDigest.getInstance("SHA-1").digest(signers!![0].toByteArray()).joinToString(":") { "%02X".format(it) }
    } catch (e: Exception) { "" }

    companion object {
        const val APP_HOST = "appassets.androidplatform.net"
        const val APP_ORIGIN = "https://$APP_HOST"
    }
}
