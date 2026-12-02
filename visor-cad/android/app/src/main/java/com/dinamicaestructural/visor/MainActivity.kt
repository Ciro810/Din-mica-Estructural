package com.dinamicaestructural.visor

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Contenedor nativo del visor. La interfaz y los motores (DWG, IFC, PDF) son la capa web
 * empaquetada en assets/www; esta actividad sólo aporta lo que el WebView no puede hacer:
 * abrir archivos del sistema, recordar los recientes y guardar o compartir los PDF.
 */
class MainActivity : ComponentActivity() {

    private lateinit var root: FrameLayout
    private lateinit var webView: WebView

    /** Archivos ofrecidos a la capa web: id → Uri de contenido. */
    private val openFiles = ConcurrentHashMap<String, Uri>()

    /** PDF exportados en esta sesión. */
    private val exports = ConcurrentHashMap<String, Export>()

    @Volatile
    private var pageReady = false
    private var pendingUri: Uri? = null
    private var saveAsToken: String? = null

    private class Export(val name: String, val file: File) {
        var out: OutputStream? = null
    }

    private val pickFile = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) offerFile(uri, persist = true)
    }

    private val saveCopy = registerForActivityResult(ActivityResultContracts.CreateDocument(PDF_MIME)) { uri ->
        val export = saveAsToken?.let { exports[it] }
        saveAsToken = null
        if (uri != null && export != null) {
            try {
                contentResolver.openOutputStream(uri)?.use { out -> export.file.inputStream().use { it.copyTo(out) } }
                callJs("exportSavedAs", queryName(uri) ?: export.name)
            } catch (e: Exception) {
                Log.w(TAG, "No se pudo guardar la copia", e)
                toast("No se pudo guardar la copia.")
            }
        }
    }

    // ───────────────────────── ciclo de vida ─────────────────────────

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        super.onCreate(savedInstanceState)

        root = FrameLayout(this)
        root.setBackgroundColor(SURFACE)
        setContentView(root)
        // El contenido queda dentro de las barras del sistema, el recorte de pantalla y el teclado
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        createWebView()
        cleanOldExports()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (!pageReady) {
                    finish()
                    return
                }
                webView.evaluateJavascript("window.VisorNative ? window.VisorNative.back() : false") { handled ->
                    if (handled != "true") finish()
                }
            }
        })

        if (savedInstanceState == null) handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onDestroy() {
        root.removeAllViews()
        webView.destroy()
        super.onDestroy()
    }

    private fun handleIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val uri = intent.data ?: return
        offerFile(uri, persist = false)
    }

    // ───────────────────────── WebView ─────────────────────────

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView() {
        pageReady = false
        webView = WebView(this)
        webView.setBackgroundColor(BACKGROUND)
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        webView.addJavascriptInterface(Bridge(), "AndroidHost")
        webView.webViewClient = Client()
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.d(TAG, "${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                return true
            }
        }
        root.addView(webView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        webView.loadUrl("$ORIGIN/index.html")
    }

    private inner class Client : WebViewClient() {

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            // Todo se sirve desde el propio APK; cualquier otra petición se rechaza
            if (url.host != HOST) return notFound()
            val path = url.path.orEmpty()
            return if (path.startsWith(FILE_PREFIX)) serveOpenFile(Uri.decode(path.substring(FILE_PREFIX.length)))
            else serveAsset(path.trimStart('/').ifEmpty { "index.html" })
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            request.url.host != HOST

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // El proceso del WebView murió (normalmente por memoria con un archivo enorme):
            // se reconstruye el visor en lugar de dejar que se cierre la aplicación.
            Log.w(TAG, "Proceso de render terminado; fallo=${detail.didCrash()}")
            root.removeView(webView)
            webView.destroy()
            openFiles.clear()
            createWebView()
            toast(getString(R.string.out_of_memory))
            return true
        }
    }

    private fun notFound() = WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private fun serveAsset(path: String): WebResourceResponse {
        if (path.contains("..")) return notFound()
        return try {
            val stream = assets.open("www/$path")
            WebResourceResponse(mimeOf(path), if (isText(path)) "utf-8" else null, stream)
        } catch (e: Exception) {
            notFound()
        }
    }

    private fun serveOpenFile(id: String): WebResourceResponse {
        val uri = openFiles[id] ?: return notFound()
        return try {
            val stream: InputStream = contentResolver.openInputStream(uri) ?: return notFound()
            val headers = HashMap<String, String>()
            headers["Cache-Control"] = "no-store"
            querySize(uri).takeIf { it > 0 }?.let { headers["Content-Length"] = it.toString() }
            WebResourceResponse("application/octet-stream", null, 200, "OK", headers, stream)
        } catch (e: Exception) {
            Log.w(TAG, "No se pudo leer $uri", e)
            notFound()
        }
    }

    private fun mimeOf(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
        "html" -> "text/html"
        "js" -> "text/javascript"
        "css" -> "text/css"
        "json" -> "application/json"
        "wasm" -> "application/wasm"
        "ttf" -> "font/ttf"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        else -> "application/octet-stream"
    }

    private fun isText(path: String) = path.endsWith(".html") || path.endsWith(".js") || path.endsWith(".css") || path.endsWith(".json")

    /** Llama a window.VisorNative.<fn>(arg) en la capa web. */
    private fun callJs(fn: String, arg: String) {
        runOnUiThread {
            if (pageReady) webView.evaluateJavascript("window.VisorNative && window.VisorNative.$fn(${JSONObject.quote(arg)})", null)
        }
    }

    private fun toast(text: String) = runOnUiThread { Toast.makeText(this, text, Toast.LENGTH_LONG).show() }

    // ───────────────────────── archivos de entrada ─────────────────────────

    private fun offerFile(uri: Uri, persist: Boolean) {
        if (persist) {
            try {
                contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            } catch (e: Exception) {
                // No todos los proveedores conceden permisos persistentes
            }
        }
        if (!pageReady) {
            pendingUri = uri
            return
        }
        val name = queryName(uri) ?: uri.lastPathSegment?.substringAfterLast('/') ?: "archivo"
        val size = querySize(uri)
        val id = UUID.randomUUID().toString()
        openFiles.clear()
        openFiles[id] = uri
        if (persist) rememberRecent(uri, name, size)
        val ref = JSONObject().put("id", id).put("name", name).put("size", size)
        callJs("fileReady", ref.toString())
    }

    private fun queryName(uri: Uri): String? = queryColumn(uri, OpenableColumns.DISPLAY_NAME) { it.getString(0) }
        ?: uri.path?.substringAfterLast('/')?.takeIf { uri.scheme == "file" }

    private fun querySize(uri: Uri): Long {
        queryColumn(uri, OpenableColumns.SIZE) { if (it.isNull(0)) null else it.getLong(0) }?.let { return it }
        val length = try {
            contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: 0L
        } catch (e: Exception) {
            0L
        }
        return length.coerceAtLeast(0L)
    }

    private fun <T> queryColumn(uri: Uri, column: String, read: (android.database.Cursor) -> T?): T? = try {
        contentResolver.query(uri, arrayOf(column), null, null, null)?.use { c -> if (c.moveToFirst()) read(c) else null }
    } catch (e: Exception) {
        null
    }

    // ───────────────────────── recientes ─────────────────────────

    private val prefs by lazy { getSharedPreferences("visor", MODE_PRIVATE) }

    private fun loadRecents(): JSONArray = try {
        JSONArray(prefs.getString(KEY_RECENTS, "[]"))
    } catch (e: Exception) {
        JSONArray()
    }

    private fun saveRecents(list: JSONArray) = prefs.edit().putString(KEY_RECENTS, list.toString()).apply()

    private fun rememberRecent(uri: Uri, name: String, size: Long) {
        val old = loadRecents()
        val list = JSONArray()
        list.put(JSONObject().put("uri", uri.toString()).put("name", name).put("size", size).put("date", System.currentTimeMillis()))
        for (i in 0 until old.length()) {
            val item = old.optJSONObject(i) ?: continue
            if (item.optString("uri") != uri.toString() && list.length() < MAX_RECENTS) list.put(item)
        }
        saveRecents(list)
    }

    private fun forgetRecent(uri: String) {
        val old = loadRecents()
        val list = JSONArray()
        for (i in 0 until old.length()) {
            val item = old.optJSONObject(i) ?: continue
            if (item.optString("uri") != uri) list.put(item)
        }
        saveRecents(list)
        try {
            contentResolver.releasePersistableUriPermission(Uri.parse(uri), Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (e: Exception) {
            // El permiso ya no existía
        }
    }

    // ───────────────────────── exportación de PDF ─────────────────────────

    private fun exportsDir(): File = File(cacheDir, "exports").apply { mkdirs() }

    private fun cleanOldExports() {
        val limit = System.currentTimeMillis() - 2L * 24 * 3600 * 1000
        exportsDir().listFiles()?.forEach { if (it.lastModified() < limit) it.delete() }
    }

    private fun exportUri(export: Export): Uri = FileProvider.getUriForFile(this, "$packageName.files", export.file, export.name)

    /** Copia el PDF a la carpeta pública de descargas y devuelve una descripción legible del destino. */
    private fun publishToDownloads(export: Export): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, export.name)
                put(MediaStore.Downloads.MIME_TYPE, PDF_MIME)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/$FOLDER")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            val item = contentResolver.insert(collection, values) ?: throw IllegalStateException("MediaStore rechazó el archivo")
            try {
                contentResolver.openOutputStream(item)?.use { out -> export.file.inputStream().use { it.copyTo(out) } }
                    ?: throw IllegalStateException("No se pudo abrir el destino")
                contentResolver.update(item, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
            } catch (e: Exception) {
                contentResolver.delete(item, null, null)
                throw e
            }
            // Si ya existía un archivo con ese nombre el sistema le añade un sufijo
            val finalName = queryColumn(item, MediaStore.Downloads.DISPLAY_NAME) { it.getString(0) } ?: export.name
            return "Descargas/$FOLDER/$finalName"
        }
        // Android 8 y 9: carpeta propia de la app, accesible sin pedir permisos
        val dir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS) ?: throw IllegalStateException("Almacenamiento no disponible")
        var target = File(dir, export.name)
        var n = 1
        while (target.exists()) target = File(dir, "${export.name.removeSuffix(".pdf")} (${n++}).pdf")
        export.file.copyTo(target)
        return "Android/data/$packageName/files/Documents/${target.name}"
    }

    // ───────────────────────── puente con JavaScript ─────────────────────────

    /** Métodos visibles desde la capa web como window.AndroidHost. Se invocan fuera del hilo principal. */
    private inner class Bridge {

        @JavascriptInterface
        fun ready() {
            runOnUiThread {
                pageReady = true
                pendingUri?.let {
                    pendingUri = null
                    offerFile(it, persist = false)
                }
            }
        }

        @JavascriptInterface
        fun appVersion(): String = try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: ""
        } catch (e: Exception) {
            ""
        }

        @JavascriptInterface
        fun pickFile() {
            runOnUiThread {
                try {
                    // DWG e IFC no tienen un tipo MIME fiable en Android: se permite elegir cualquiera
                    pickFile.launch(arrayOf("*/*"))
                } catch (e: ActivityNotFoundException) {
                    toast("Este dispositivo no tiene un selector de archivos.")
                }
            }
        }

        @JavascriptInterface
        fun getRecents(): String = loadRecents().toString()

        @JavascriptInterface
        fun openRecent(uri: String) {
            runOnUiThread {
                val parsed = Uri.parse(uri)
                val readable = try {
                    contentResolver.openInputStream(parsed)?.close()
                    true
                } catch (e: Exception) {
                    false
                }
                if (readable) offerFile(parsed, persist = true)
                else {
                    forgetRecent(uri)
                    callJs("fileError", "Ese archivo ya no está disponible (se movió, se borró o caducó el permiso). Ábrelo de nuevo con «Abrir archivo».")
                }
            }
        }

        @JavascriptInterface
        fun removeRecent(uri: String) = forgetRecent(uri)

        @JavascriptInterface
        fun beginExport(name: String): String = try {
            val token = UUID.randomUUID().toString()
            val clean = name.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").ifBlank { "plano.pdf" }
            val export = Export(if (clean.endsWith(".pdf", ignoreCase = true)) clean else "$clean.pdf", File(exportsDir(), "$token.pdf"))
            export.out = FileOutputStream(export.file).buffered()
            exports[token] = export
            token
        } catch (e: Exception) {
            Log.w(TAG, "beginExport", e)
            ""
        }

        @JavascriptInterface
        fun appendExport(token: String, base64: String): Boolean = try {
            exports[token]!!.out!!.write(Base64.decode(base64, Base64.DEFAULT))
            true
        } catch (e: Exception) {
            Log.w(TAG, "appendExport", e)
            false
        }

        @JavascriptInterface
        fun finishExport(token: String): String {
            val result = JSONObject()
            val export = exports[token] ?: return result.put("ok", false).put("error", "Exportación desconocida.").toString()
            return try {
                export.out?.close()
                export.out = null
                result.put("ok", true).put("location", publishToDownloads(export)).toString()
            } catch (e: Exception) {
                Log.w(TAG, "finishExport", e)
                // El PDF sigue disponible en la caché para abrirlo, compartirlo o guardarlo a mano
                if (export.file.length() > 0) result.put("ok", true).put("location", "No se pudo copiar a Descargas; usa «Guardar copia en otra carpeta».").toString()
                else result.put("ok", false).put("error", e.message ?: "No se pudo guardar.").toString()
            }
        }

        @JavascriptInterface
        fun openExport(token: String) {
            val export = exports[token] ?: return
            runOnUiThread {
                val intent = Intent(Intent.ACTION_VIEW)
                    .setDataAndType(exportUri(export), PDF_MIME)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                try {
                    startActivity(Intent.createChooser(intent, getString(R.string.open_with)))
                } catch (e: ActivityNotFoundException) {
                    toast(getString(R.string.no_pdf_app))
                }
            }
        }

        @JavascriptInterface
        fun shareExport(token: String) {
            val export = exports[token] ?: return
            runOnUiThread {
                val uri = exportUri(export)
                val intent = Intent(Intent.ACTION_SEND)
                    .setType(PDF_MIME)
                    .putExtra(Intent.EXTRA_STREAM, uri)
                    .putExtra(Intent.EXTRA_SUBJECT, export.name)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                intent.clipData = ClipData.newRawUri(export.name, uri)
                try {
                    startActivity(Intent.createChooser(intent, getString(R.string.share_with)))
                } catch (e: ActivityNotFoundException) {
                    toast("No hay aplicaciones para compartir.")
                }
            }
        }

        @JavascriptInterface
        fun saveExportAs(token: String) {
            val export = exports[token] ?: return
            runOnUiThread {
                saveAsToken = token
                try {
                    saveCopy.launch(export.name)
                } catch (e: ActivityNotFoundException) {
                    toast("Este dispositivo no tiene un selector de archivos.")
                }
            }
        }
    }

    private companion object {
        const val TAG = "VisorCAD"
        const val HOST = "appassets.androidplatform.net"
        const val ORIGIN = "https://$HOST"
        const val FILE_PREFIX = "/__file/"
        const val PDF_MIME = "application/pdf"
        const val FOLDER = "VisorCAD"
        const val KEY_RECENTS = "recents"
        const val MAX_RECENTS = 12
        val SURFACE = Color.parseColor("#171C22")
        val BACKGROUND = Color.parseColor("#0F1317")
    }
}
