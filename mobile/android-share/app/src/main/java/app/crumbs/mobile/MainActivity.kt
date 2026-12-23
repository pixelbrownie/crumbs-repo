package app.crumbs.mobile

import android.annotation.SuppressLint
import android.content.Context
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
        }

        // Allow /settings or /connect to sync the capture token directly to native SharedPreferences
        webView.addJavascriptInterface(CrumbsNativeBridge(this), "CrumbsNative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                return false
            }
        }

        webView.loadUrl("https://crumbsbypixel.vercel.app/")
    }

    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    class CrumbsNativeBridge(private val context: Context) {
        @JavascriptInterface
        fun saveCaptureToken(token: String) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putString(KEY_CAPTURE_TOKEN, token.trim()).apply()
        }
    }

    companion object {
        const val PREFS_NAME = "crumbs_prefs"
        const val KEY_CAPTURE_TOKEN = "capture_token"
    }
}
