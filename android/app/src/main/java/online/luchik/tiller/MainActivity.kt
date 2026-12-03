package online.luchik.tiller

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import java.io.File

/**
 * Full-screen WebView around the Tiller helm at [BuildConfig.TILLER_URL].
 *
 * The baked token rides the launch URL as `?token=`; the web client exchanges
 * it for a session cookie and scrubs it from history, so persisted cookies
 * keep later navigations authenticated. Known gap: the Push API does not
 * exist inside a WebView, so web-push notifications never fire here.
 */
class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutputUri: Uri? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null

    private val appHost: String = Uri.parse(BuildConfig.TILLER_URL).host ?: ""

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            pendingWebPermissionRequest?.let { answerWebPermission(it) }
            pendingWebPermissionRequest = null
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = filePathCallback ?: return@registerForActivityResult
            filePathCallback = null
            val picked = result.data?.data
            val uris = when {
                result.resultCode != RESULT_OK -> null
                picked != null -> arrayOf(picked)
                cameraOutputUri != null -> arrayOf(cameraOutputUri!!)
                else -> null
            }
            callback.onReceiveValue(uris)
            cameraOutputUri = null
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(Color.BLACK)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                // The client is mobile-first; the desktop viewport would fight it.
                useWideViewPort = false
                cacheMode = WebSettings.LOAD_DEFAULT
                allowFileAccess = false
                allowContentAccess = true
            }
            webViewClient = HelmWebViewClient()
            webChromeClient = HelmWebChromeClient()
        }
        CookieManager.getInstance().setAcceptCookie(true)
        setContentView(webView)

        onBackPressedDispatcher.addCallback(this) {
            if (webView.canGoBack()) webView.goBack() else finish()
        }

        // Ask for camera + mic up front so getUserMedia and the capture input
        // succeed on first use without a mid-gesture prompt.
        val wanted = arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
            .filterNot(::hasPermission)
        if (wanted.isNotEmpty()) permissionLauncher.launch(wanted.toTypedArray())

        if (savedInstanceState == null) {
            webView.loadUrl("${BuildConfig.TILLER_URL}/?token=${BuildConfig.TILLER_TOKEN}")
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onPause() {
        super.onPause()
        // The session cookie must survive process death.
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        webView.destroy()
        super.onDestroy()
    }

    private fun hasPermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    /** Grants the page whatever subset of its request Android has granted us. */
    private fun answerWebPermission(request: PermissionRequest) {
        val grantable = request.resources.filter { resource ->
            when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> hasPermission(Manifest.permission.RECORD_AUDIO)
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> hasPermission(Manifest.permission.CAMERA)
                else -> false
            }
        }
        if (grantable.isEmpty()) request.deny() else request.grant(grantable.toTypedArray())
    }

    private inner class HelmWebViewClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            val external = url.scheme !in setOf("http", "https") || url.host != appHost
            if (!external) return false
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
            return true
        }
    }

    private inner class HelmWebChromeClient : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            val missing = request.resources.mapNotNull { resource ->
                when (resource) {
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                        Manifest.permission.RECORD_AUDIO.takeUnless(::hasPermission)
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                        Manifest.permission.CAMERA.takeUnless(::hasPermission)
                    else -> null
                }
            }
            if (missing.isEmpty()) {
                answerWebPermission(request)
            } else {
                pendingWebPermissionRequest = request
                permissionLauncher.launch(missing.toTypedArray())
            }
        }

        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            filePathCallback?.onReceiveValue(null)
            filePathCallback = callback
            cameraOutputUri = null

            val accept = params.acceptTypes.orEmpty().filter { it.isNotBlank() }
            val getContent = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = accept.firstOrNull() ?: "*/*"
                if (accept.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, accept.toTypedArray())
            }

            // Offer the camera alongside the picker whenever images qualify —
            // the composer's input is `accept="image/*" capture="environment"`.
            val wantsImages = accept.isEmpty() || accept.any { it.startsWith("image") }
            val cameraIntent = if (wantsImages && hasPermission(Manifest.permission.CAMERA)) {
                val photo = File(cacheDir, "camera/${System.currentTimeMillis()}.jpg")
                photo.parentFile?.mkdirs()
                cameraOutputUri = FileProvider.getUriForFile(
                    this@MainActivity, "$packageName.fileprovider", photo,
                )
                Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                    .putExtra(MediaStore.EXTRA_OUTPUT, cameraOutputUri)
            } else null

            val chooser = Intent(Intent.ACTION_CHOOSER).apply {
                putExtra(Intent.EXTRA_INTENT, getContent)
                putExtra(Intent.EXTRA_TITLE, "Attach")
                if (cameraIntent != null) {
                    putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(cameraIntent))
                }
            }
            return runCatching { fileChooserLauncher.launch(chooser) }.fold(
                onSuccess = { true },
                onFailure = {
                    filePathCallback?.onReceiveValue(null)
                    filePathCallback = null
                    false
                },
            )
        }
    }
}
