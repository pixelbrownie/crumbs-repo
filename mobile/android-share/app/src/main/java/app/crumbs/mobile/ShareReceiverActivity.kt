package app.crumbs.mobile

import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.EditText
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Transparent Share-Sheet receiver.
 * Sends shared URLs directly to POST /api/capture with defer_enrichment=true in the background,
 * shows a brief Toast, and closes immediately so the user stays in their scrolling app.
 */
class ShareReceiverActivity : AppCompatActivity() {
    private val executor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val sharedText = intent?.getStringExtra(Intent.EXTRA_TEXT) ?: ""
        val sharedSubject = intent?.getStringExtra(Intent.EXTRA_SUBJECT)
        val extractedUrl = extractFirstUrl(sharedText)

        if (extractedUrl == null) {
            Toast.makeText(this, "No product link found to save", Toast.LENGTH_SHORT).show()
            finish()
            return
        }

        val prefs = getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE)
        val token = prefs.getString(MainActivity.KEY_CAPTURE_TOKEN, null)

        if (token.isNullOrBlank()) {
            promptForTokenOnce(extractedUrl, sharedSubject)
            return
        }

        sendInBackgroundAndExit(token, extractedUrl, sharedSubject)
    }

    private fun promptForTokenOnce(url: String, title: String?) {
        val input = EditText(this).apply {
            hint = "Paste crmb_... token from crumbs settings"
        }

        AlertDialog.Builder(this)
            .setTitle("Connect crumbs")
            .setMessage("Paste your capture token once from crumbsbypixel.vercel.app/settings to enable instant background saving.")
            .setView(input)
            .setPositiveButton("Save") { _, _ ->
                val entered = input.text.toString().trim()
                if (entered.isNotEmpty()) {
                    getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE)
                        .edit()
                        .putString(MainActivity.KEY_CAPTURE_TOKEN, entered)
                        .apply()
                    sendInBackgroundAndExit(entered, url, title)
                } else {
                    finish()
                }
            }
            .setNegativeButton("Cancel") { _, _ -> finish() }
            .setOnCancelListener { finish() }
            .show()
    }

    private fun sendInBackgroundAndExit(token: String, productUrl: String, pageTitle: String?) {
        Toast.makeText(this, "Saved to crumbs", Toast.LENGTH_SHORT).show()

        executor.execute {
            try {
                val endpoint = URL("https://crumbsbypixel.vercel.app/api/capture")
                val conn = (endpoint.openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    setRequestProperty("Content-Type", "application/json")
                    setRequestProperty("Authorization", "Bearer $token")
                    connectTimeout = 8000
                    readTimeout = 8000
                    doOutput = true
                }

                val payload = JSONObject().apply {
                    put("product_url", productUrl)
                    if (!pageTitle.isNullOrBlank()) put("page_title", pageTitle)
                    put("defer_enrichment", true)
                }

                conn.outputStream.use { os ->
                    os.write(payload.toString().toByteArray(Charsets.UTF_8))
                }

                val code = conn.responseCode
                if (code == 401) {
                    mainHandler.post {
                        Toast.makeText(this, "Invalid crumbs token — check /settings", Toast.LENGTH_LONG).show()
                    }
                }
                conn.disconnect()
            } catch (_: Exception) {
                mainHandler.post {
                    Toast.makeText(this, "Could not reach crumbs", Toast.LENGTH_SHORT).show()
                }
            }
        }

        // Return immediately to the source app (Instagram, Myntra, Chrome, etc.)
        finish()
        overridePendingTransition(0, 0)
    }

    private fun extractFirstUrl(text: String): String? {
        val regex = Regex("https?://[^\\s\"'<>]+", RegexOption.IGNORE_CASE)
        return regex.find(text)?.value?.trimEnd(')', ',', '.', ';', '!', '?')
    }
}
