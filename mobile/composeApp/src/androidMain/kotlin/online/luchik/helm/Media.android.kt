package online.luchik.helm

import android.Manifest
import android.content.pm.PackageManager
import android.media.MediaPlayer
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.activity.result.PickVisualMediaRequest
import java.io.File

/**
 * Activity-scoped launchers. Registered in MainActivity.onCreate — Android
 * demands registration before RESUMED, so the launchers live here and the
 * `Media` actual just fires them.
 */
internal object MediaHost {
    private var audioLauncher: ActivityResultLauncher<String>? = null
    private var imageLauncher: ActivityResultLauncher<String>? = null
    private var filesLauncher: ActivityResultLauncher<Array<String>>? = null
    private var photosLauncher: ActivityResultLauncher<PickVisualMediaRequest>? = null
    private var cameraLauncher: ActivityResultLauncher<Uri>? = null
    private var cameraFile: File? = null
    private var onCamera: ((FilePickResult) -> Unit)? = null
    private var permissionLauncher: ActivityResultLauncher<String>? = null
    private var permissionsLauncher: ActivityResultLauncher<Array<String>>? = null
    private var onPermissions: ((Map<String, Boolean>) -> Unit)? = null
    var activity: ComponentActivity? = null

    var onAudio: ((PickedFile?) -> Unit)? = null
    var onImage: ((PickedFile?) -> Unit)? = null
    private var onFiles: ((FilePickResult) -> Unit)? = null

    fun init(host: ComponentActivity) {
        activity = host
        audioLauncher = host.registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            deliver(uri, onAudio.also { onAudio = null })
        }
        imageLauncher = host.registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            deliver(uri, onImage.also { onImage = null })
        }
        filesLauncher = host.registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            val callback = onFiles.also { onFiles = null } ?: return@registerForActivityResult
            deliverFiles(host, uris, callback)
        }
        photosLauncher = host.registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_ATTACHMENT_COUNT)) { uris ->
            val callback = onFiles.also { onFiles = null } ?: return@registerForActivityResult
            deliverFiles(host, uris, callback, photos = true)
        }
        cameraLauncher = host.registerForActivityResult(ActivityResultContracts.TakePicture()) { success ->
            val file = cameraFile.also { cameraFile = null }
            val callback = onCamera.also { onCamera = null }
            Thread {
                val result = if (!success || file == null) FilePickResult() else runCatching {
                    attachmentSizeError(file.name, file.length())?.let { error(it) }
                    val bytes = file.inputStream().use { it.readBytes() }
                    attachmentSizeError(file.name, bytes.size.toLong())?.let { error(it) }
                    // A camera photo is the largest kind there is: sent at 2048 px, upright.
                    FilePickResult(listOf(pickedPhoto(file.name, bytes)))
                }.getOrElse { FilePickResult(errors = listOf(it.message ?: "Could not read the photo.")) }
                file?.delete()
                callback?.invoke(result)
            }.start()
        }
        permissionLauncher =
            host.registerForActivityResult(ActivityResultContracts.RequestPermission()) { }
        permissionsLauncher =
            host.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
                onPermissions.also { onPermissions = null }?.invoke(result)
            }
    }

    /** Ask for several permissions at once and hear back; an empty map means the request never ran. */
    fun askPermissions(permissions: Array<String>, callback: (Map<String, Boolean>) -> Unit) {
        val launcher = permissionsLauncher
        if (launcher == null || onPermissions != null) { callback(emptyMap()); return }
        onPermissions = callback
        runCatching { launcher.launch(permissions) }.onFailure {
            onPermissions = null
            callback(emptyMap())
        }
    }

    private fun deliverFiles(host: ComponentActivity, uris: List<Uri>, callback: (FilePickResult) -> Unit, photos: Boolean = false) {
            Thread {
                val files = mutableListOf<PickedFile>()
                val errors = mutableListOf<String>()
                var total = 0
                if (uris.size > MAX_ATTACHMENT_COUNT) errors += "Select at most $MAX_ATTACHMENT_COUNT files at once."
                for (uri in uris.take(MAX_ATTACHMENT_COUNT)) {
                    var name = "picked.bin"
                    runCatching {
                        val resolver = host.contentResolver
                        resolver.query(uri, null, null, null, null)?.use { cursor ->
                            if (cursor.moveToFirst()) {
                                val nameAt = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                                if (nameAt >= 0) name = cursor.getString(nameAt) ?: name
                                val sizeAt = cursor.getColumnIndex(OpenableColumns.SIZE)
                                if (sizeAt >= 0 && !cursor.isNull(sizeAt)) {
                                    attachmentSizeError(name, cursor.getLong(sizeAt))?.let { error(it) }
                                }
                            }
                        }
                        val budget = minOf(MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BATCH_BYTES - total)
                        val bytes = resolver.openInputStream(uri)?.use { readBounded(it, name, budget) }
                            ?: error("Cannot open $name.")
                        attachmentSizeError(name, bytes.size.toLong())?.let { error(it) }
                        val picked = if (photos) pickedPhoto(name, bytes) else PickedFile(name, bytes)
                        attachmentSizeError(picked.name, picked.bytes.size.toLong())?.let { error(it) }
                        check(picked.bytes.size <= budget) { "$name exceeds the file or 50 MiB selection limit." }
                        total += picked.bytes.size
                        files += picked
                    }.onFailure { errors += it.message ?: "Cannot read $name." }
                }
                callback(FilePickResult(files, errors))
            }.start()
    }

    /** Photos leave at most this many px on the long edge (the web client's photoUpload.ts matches). */
    private const val PHOTO_MAX_EDGE = 2048
    private const val PHOTO_JPEG_QUALITY = 85
    /** A JPEG already within the edge and this small goes up as it is. */
    private const val PHOTO_KEEP_BYTES = 1_500_000

    /**
     * A picked or captured photo as it is sent: at most [PHOTO_MAX_EDGE] px on the long edge, JPEG
     * at [PHOTO_JPEG_QUALITY], EXIF orientation baked into the pixels, the metadata (location
     * included) left behind. Hermes read full-size 2.4–4.2 MB phone photos for minutes before the
     * model said a word (2026-10-23). HEIC/HEIF always converts; PNG, GIF and WebP keep their pixels
     * (screenshots, transparency, animation); a JPEG this device cannot decode goes up as it is.
     */
    private fun pickedPhoto(name: String, bytes: ByteArray): PickedFile {
        val compatibleName = compatiblePhotoName(name)
        val converting = compatibleName != name
        val jpeg = name.substringAfterLast('.', "").lowercase() in setOf("jpg", "jpeg")
        if (!converting && !jpeg) return PickedFile(name, bytes)
        if (converting) {
            check(Build.VERSION.SDK_INT >= 28) { "This Android version cannot convert $name. Choose JPEG or PNG instead." }
            return PickedFile(compatibleName, scaledJpeg(bytes, force = true) ?: error("Could not convert $name to JPEG."))
        }
        val scaled = runCatching { scaledJpeg(bytes, force = false) }.getOrNull() ?: return PickedFile(name, bytes)
        return PickedFile(name, scaled)
    }

    /** [bytes] upright as JPEG within [PHOTO_MAX_EDGE]; null when the photo is fine as it is (unless [force]). */
    private fun scaledJpeg(bytes: ByteArray, force: Boolean): ByteArray? {
        // The long edge is the same rotated or not, so the raw bounds decide (when this
        // decoder can read them; ImageDecoder decides from its own header otherwise).
        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val long = maxOf(bounds.outWidth, bounds.outHeight)
        val known = long > 0
        val scale = if (known && long > PHOTO_MAX_EDGE) PHOTO_MAX_EDGE.toDouble() / long else 1.0
        if (!force && (!known || (scale == 1.0 && bytes.size <= PHOTO_KEEP_BYTES))) return null
        val bitmap = uprightBitmap(bytes, if (known) scale else null) ?: return null
        val encoded = try {
            java.io.ByteArrayOutputStream().use { stream ->
                check(bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, PHOTO_JPEG_QUALITY, stream)) { "JPEG encoding failed." }
                stream.toByteArray()
            }
        } finally { bitmap.recycle() }
        // Re-encoding at the same size only pays when it is smaller.
        return if (!force && scale == 1.0 && encoded.size >= bytes.size) null else encoded
    }

    /**
     * The photo decoded upright (EXIF orientation applied) at [scale] — null: decide from the
     * decoder's own header — or null when it cannot be decoded.
     */
    private fun uprightBitmap(bytes: ByteArray, scale: Double?): android.graphics.Bitmap? {
        if (Build.VERSION.SDK_INT >= 28) {
            // ImageDecoder applies JPEG/HEIC orientation itself; its size is the upright size.
            return android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))) { decoder, info, _ ->
                decoder.allocator = android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE
                val edge = maxOf(info.size.width, info.size.height)
                val factor = scale ?: if (edge > PHOTO_MAX_EDGE) PHOTO_MAX_EDGE.toDouble() / edge else 1.0
                if (factor < 1.0) decoder.setTargetSize(maxOf(1, Math.round(info.size.width * factor).toInt()), maxOf(1, Math.round(info.size.height * factor).toInt()))
            }
        }
        // API 26–27: BitmapFactory ignores EXIF, so the orientation tag is applied by hand.
        val target = scale ?: 1.0
        val options = android.graphics.BitmapFactory.Options()
        var sample = 1
        while (target * sample * 2 <= 1.0) sample *= 2
        options.inSampleSize = sample
        val raw = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: return null
        val orientation = runCatching {
            android.media.ExifInterface(java.io.ByteArrayInputStream(bytes))
                .getAttributeInt(android.media.ExifInterface.TAG_ORIENTATION, android.media.ExifInterface.ORIENTATION_NORMAL)
        }.getOrDefault(android.media.ExifInterface.ORIENTATION_NORMAL)
        val matrix = android.graphics.Matrix()
        val remaining = (target * sample).toFloat()
        if (remaining < 1f) matrix.postScale(remaining, remaining)
        when (orientation) {
            android.media.ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
            android.media.ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            android.media.ExifInterface.ORIENTATION_FLIP_VERTICAL -> { matrix.postRotate(180f); matrix.postScale(-1f, 1f) }
            android.media.ExifInterface.ORIENTATION_TRANSPOSE -> { matrix.postRotate(90f); matrix.postScale(-1f, 1f) }
            android.media.ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            android.media.ExifInterface.ORIENTATION_TRANSVERSE -> { matrix.postRotate(-90f); matrix.postScale(-1f, 1f) }
            android.media.ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(-90f)
        }
        if (matrix.isIdentity) return raw
        val upright = android.graphics.Bitmap.createBitmap(raw, 0, 0, raw.width, raw.height, matrix, true)
        if (upright !== raw) raw.recycle()
        return upright
    }

    fun launchPhotos(callback: (FilePickResult) -> Unit) {
        if (onFiles != null) { callback(FilePickResult(errors = listOf("A file picker is already open."))); return }
        val launcher = photosLauncher
        if (launcher == null) { callback(FilePickResult(errors = listOf("Photo picker unavailable."))); return }
        onFiles = callback
        runCatching { launcher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
            .onFailure { onFiles = null; callback(FilePickResult(errors = listOf("Could not open the photo picker."))) }
    }

    fun launchCamera(callback: (FilePickResult) -> Unit) {
        if (onCamera != null) { callback(FilePickResult(errors = listOf("The camera is already open."))); return }
        val host = activity
        val launcher = cameraLauncher
        if (host == null || launcher == null) { callback(FilePickResult(errors = listOf("Camera unavailable."))); return }
        runCatching {
            val directory = File(host.cacheDir, "camera").apply { mkdirs() }
            val file = File.createTempFile("photo-", ".jpg", directory)
            cameraFile = file
            onCamera = callback
            launcher.launch(FileProvider.getUriForFile(host, host.packageName + ".camera", file))
        }.onFailure {
            cameraFile?.delete(); cameraFile = null; onCamera = null
            callback(FilePickResult(errors = listOf("Could not open the camera. Check that a camera app is installed.")))
        }
    }

    /** Read at most `budget` bytes; anything larger fails before it is in memory. */
    private fun readBounded(stream: java.io.InputStream, name: String, budget: Int): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val count = stream.read(buffer, 0, minOf(buffer.size, budget + 1 - out.size()))
            if (count < 0) break
            out.write(buffer, 0, count)
            check(out.size() <= budget) { "$name exceeds the file or 50 MiB selection limit." }
        }
        return out.toByteArray()
    }

    fun launchAudio() = audioLauncher?.launch("audio/*")
    fun launchImage() = imageLauncher?.launch("image/*")
    fun launchFiles(callback: (FilePickResult) -> Unit) {
        if (onFiles != null) { callback(FilePickResult(errors = listOf("A file picker is already open."))); return }
        val launcher = filesLauncher
        if (launcher == null) { callback(FilePickResult(errors = listOf("File picker unavailable."))); return }
        onFiles = callback
        runCatching { launcher.launch(arrayOf("*/*")) }.onFailure {
            onFiles = null
            callback(FilePickResult(errors = listOf("Could not open the file picker.")))
        }
    }
    fun askRecordPermission() = permissionLauncher?.launch(Manifest.permission.RECORD_AUDIO)

    fun audioReadPermission(): String =
        if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO
        else Manifest.permission.READ_EXTERNAL_STORAGE

    fun askAudioReadPermission() = permissionLauncher?.launch(audioReadPermission())

    private fun deliver(uri: Uri?, callback: ((PickedFile?) -> Unit)?) {
        val cb = callback ?: return
        if (uri == null) {
            cb(null)
            return
        }
        // Content reads can be tens of MB — never on the main thread, and never
        // past the attachment budget the multi-pickers enforce: a 2 GB "audio"
        // pick fails here, not as an OOM inside the composer.
        Thread {
            val picked = runCatching {
                val resolver = AppContext.app.contentResolver
                var name = "picked.bin"
                resolver.query(uri, null, null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nameAt = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (nameAt >= 0) name = cursor.getString(nameAt) ?: name
                        val sizeAt = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (sizeAt >= 0 && !cursor.isNull(sizeAt)) {
                            attachmentSizeError(name, cursor.getLong(sizeAt))?.let { error(it) }
                        }
                    }
                }
                val bytes = resolver.openInputStream(uri)?.use { readBounded(it, name, MAX_ATTACHMENT_BYTES) }
                    ?: error("Cannot open $name.")
                attachmentSizeError(name, bytes.size.toLong())?.let { error(it) }
                PickedFile(name, bytes)
            }.getOrNull()
            cb(picked)
        }.start()
    }
}

actual object Media {
    actual fun pickImages(onResult: (FilePickResult) -> Unit) = MediaHost.launchPhotos(onResult)
    actual fun takePhoto(onResult: (FilePickResult) -> Unit) = MediaHost.launchCamera(onResult)
    actual fun pickFiles(onResult: (FilePickResult) -> Unit) = MediaHost.launchFiles(onResult)

    private var player: MediaPlayer? = null
    private var playbackFile: File? = null
    private var audioFocus: AudioFocusRequest? = null
    private var playbackDone: (() -> Unit)? = null
    private val audioManager get() = AppContext.app.getSystemService(android.content.Context.AUDIO_SERVICE) as AudioManager
    private var recorder: MediaRecorder? = null
    private var recordFile: File? = null
    private var projectedRecorder: online.luchik.helm.voice.ProjectedClipRecorder? = null

    actual fun pickAudio(onResult: (PickedFile?) -> Unit) {
        MediaHost.onAudio = onResult
        MediaHost.launchAudio()
    }

    actual fun pickImage(onResult: (PickedFile?) -> Unit) {
        MediaHost.onImage = onResult
        MediaHost.launchImage()
    }

    actual fun listCallRecordings(onResult: (List<RecordingMeta>) -> Unit) {
        val granted = ContextCompat.checkSelfPermission(
            AppContext.app, MediaHost.audioReadPermission(),
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            MediaHost.askAudioReadPermission()
            onResult(emptyList())
            return
        }
        Thread {
            val rows = runCatching {
                val resolver = AppContext.app.contentResolver
                val projection = arrayOf(
                    android.provider.MediaStore.Audio.Media._ID,
                    android.provider.MediaStore.Audio.Media.DISPLAY_NAME,
                    android.provider.MediaStore.Audio.Media.DATE_ADDED,
                    android.provider.MediaStore.Audio.Media.DURATION,
                    android.provider.MediaStore.Audio.Media.SIZE,
                )
                val out = mutableListOf<RecordingMeta>()
                resolver.query(
                    android.provider.MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                    projection,
                    // Samsung keeps call recordings under Recordings/Call.
                    "${android.provider.MediaStore.Audio.Media.RELATIVE_PATH} LIKE ?",
                    arrayOf("%Recordings/Call%"),
                    "${android.provider.MediaStore.Audio.Media.DATE_ADDED} DESC",
                )?.use { cursor ->
                    while (cursor.moveToNext() && out.size < 100) {
                        out.add(
                            RecordingMeta(
                                id = cursor.getLong(0).toString(),
                                name = cursor.getString(1) ?: "recording",
                                addedAt = cursor.getLong(2),
                                durationMs = cursor.getLong(3),
                                sizeBytes = cursor.getLong(4),
                            ),
                        )
                    }
                }
                out
            }.getOrDefault(emptyList())
            onResult(rows)
        }.start()
    }

    actual fun loadRecording(id: String, name: String, onResult: (PickedFile?) -> Unit) {
        Thread {
            val picked = runCatching {
                val uri = android.content.ContentUris.withAppendedId(
                    android.provider.MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                    id.toLong(),
                )
                AppContext.app.contentResolver.openInputStream(uri)?.use { stream ->
                    PickedFile(name, stream.readBytes())
                }
            }.getOrNull()
            onResult(picked)
        }.start()
    }

    actual fun playAudio(bytes: ByteArray, onDone: () -> Unit) {
        stopAudio()
        playbackDone = onDone
        runCatching {
            val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
            val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener { change ->
                    if (change < 0) stopAudio()
                }.build()
            audioFocus = focus
            check(audioManager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) { "Audio focus unavailable" }
            val file = File.createTempFile("clip", ".mp3", AppContext.app.cacheDir)
            playbackFile = file
            file.writeBytes(bytes)
            val next = MediaPlayer()
            player = next
            next.apply {
                setAudioAttributes(attributes)
                setDataSource(file.absolutePath)
                setOnCompletionListener {
                    stopAudio()
                }
                setOnErrorListener { _, _, _ -> stopAudio(); true }
                setOnPreparedListener { if (player === it) it.start() }
                prepareAsync()
            }
        }.onFailure { stopAudio() }
    }

    actual fun stopAudio() {
        val old = player
        player = null
        runCatching { old?.stop() }
        runCatching { old?.release() }
        audioFocus?.let { runCatching { audioManager.abandonAudioFocusRequest(it) } }
        audioFocus = null
        playbackFile?.delete()
        playbackFile = null
        val done = playbackDone
        playbackDone = null
        done?.invoke()
    }

    actual fun startRecording(): Boolean {
        // Never compete with the explicit background wake listener for audio.
        if (online.luchik.helm.assistant.WakeService.status != "off" || online.luchik.helm.assistant.RealtimeService.active) {
            AppContext.app.stopService(android.content.Intent(AppContext.app, online.luchik.helm.assistant.WakeService::class.java))
            AppContext.app.stopService(android.content.Intent(AppContext.app, online.luchik.helm.assistant.RealtimeService::class.java))
            return false // service cancellation releases its recorder; tap Start again
        }
        if (recorder != null || projectedRecorder != null) return false
        stopAudio()
        val granted = ContextCompat.checkSelfPermission(
            AppContext.app, Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            MediaHost.askRecordPermission()
            return false
        }
        CarHostState.createAudio()?.let { audio ->
            return runCatching {
                online.luchik.helm.voice.ProjectedClipRecorder(audio).also {
                    projectedRecorder = it
                    it.start()
                }
                true
            }.getOrElse { stopRecording(); false }
        }
        return runCatching {
            val file = File.createTempFile("dictation", ".m4a", AppContext.app.cacheDir)
            recordFile = file
            @Suppress("DEPRECATION")
            val rec = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(AppContext.app) else MediaRecorder()
            recorder = rec
            rec.setAudioSource(MediaRecorder.AudioSource.MIC)
            rec.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            rec.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            rec.setAudioEncodingBitRate(96_000)
            rec.setAudioSamplingRate(44_100)
            rec.setOutputFile(file.absolutePath)
            rec.prepare()
            rec.start()
            true
        }.getOrElse { stopRecording(); false }
    }

    actual fun recordingLevel(): Float = projectedRecorder?.level ?:
        runCatching { (recorder?.maxAmplitude ?: 0) / 32768f }.getOrDefault(0f)

    actual fun stopRecording(): ByteArray? {
        projectedRecorder?.let { clip ->
            projectedRecorder = null
            return clip.stop()
        }
        val rec = recorder ?: return null
        recorder = null
        val file = recordFile
        recordFile = null
        return runCatching {
            rec.stop()
            val bytes = file?.readBytes()
            // A tap, not speech — MediaRecorder writes headers regardless.
            bytes?.takeIf { it.size > 4_000 }
        }.also {
            runCatching { rec.release() }
            file?.delete()
        }.getOrNull()
    }
}
