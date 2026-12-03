@file:OptIn(kotlinx.cinterop.ExperimentalForeignApi::class, kotlinx.cinterop.BetaInteropApi::class)

package online.luchik.helm

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.usePinned
import kotlin.math.pow
import platform.AVFAudio.AVAudioPlayer
import platform.AVFAudio.AVAudioPlayerDelegateProtocol
import platform.AVFAudio.AVAudioRecorder
import platform.AVFAudio.AVAudioSession
import platform.AVFAudio.AVAudioSessionCategoryRecord
import platform.AVFAudio.AVAudioSessionCategoryPlayback
import platform.AVFAudio.AVAudioSessionRecordPermissionGranted
import platform.AVFAudio.AVFormatIDKey
import platform.AVFAudio.AVSampleRateKey
import platform.AVFAudio.AVNumberOfChannelsKey
import platform.AVFAudio.AVEncoderBitRateKey
import platform.CoreAudioTypes.kAudioFormatMPEG4AAC
import platform.AVFAudio.setActive
import platform.Foundation.NSData
import platform.Foundation.NSError
import platform.Foundation.NSFileManager
import platform.Foundation.NSFileHandle
import platform.Foundation.fileHandleForReadingFromURL
import platform.Foundation.readDataOfLength
import platform.Foundation.closeFile
import platform.Foundation.NSTemporaryDirectory
import platform.Foundation.NSUUID
import platform.Foundation.NSURL
import platform.Foundation.create
import platform.Foundation.dataWithContentsOfURL
import platform.UIKit.UIApplication
import platform.UIKit.UIDocumentPickerViewController
import platform.UIKit.UIDocumentPickerDelegateProtocol
import platform.UIKit.UIViewController
import platform.UIKit.UIImage
import platform.UIKit.UIImageJPEGRepresentation
import platform.UIKit.UIImagePickerController
import platform.UIKit.UIImagePickerControllerDelegateProtocol
import platform.UIKit.UINavigationControllerDelegateProtocol
import platform.UIKit.UIImagePickerControllerSourceType.UIImagePickerControllerSourceTypeCamera
import platform.UIKit.UIImagePickerControllerOriginalImage
import platform.PhotosUI.PHPickerViewController
import platform.PhotosUI.PHPickerViewControllerDelegateProtocol
import platform.PhotosUI.PHPickerConfiguration
import platform.PhotosUI.PHPickerFilter
import platform.PhotosUI.PHPickerResult
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import platform.UniformTypeIdentifiers.UTTypeAudio
import platform.UniformTypeIdentifiers.UTTypeImage
import platform.UniformTypeIdentifiers.UTTypeItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import platform.darwin.NSObject
import platform.posix.memcpy

@OptIn(ExperimentalForeignApi::class)
private fun NSData.toByteArray(): ByteArray {
    val size = length.toInt()
    if (size == 0) return ByteArray(0)
    val out = ByteArray(size)
    out.usePinned { pinned -> memcpy(pinned.addressOf(0), bytes, length) }
    return out
}

private fun pickedPhoto(name: String, data: NSData, budget: Int): PickedFile {
    val compatibleName = compatiblePhotoName(name)
    val encoded = if (compatibleName == name) data else {
        val image = UIImage(data = data) ?: error("Could not decode $name. Choose JPEG or PNG instead.")
        UIImageJPEGRepresentation(image, 0.92) ?: error("Could not convert $name to JPEG.")
    }
    check(encoded.length <= budget.toULong()) { "$name exceeds the file or 50 MiB selection limit." }
    attachmentSizeError(compatibleName, encoded.length.toLong())?.let { error(it) }
    return PickedFile(compatibleName, encoded.toByteArray())
}

/** Held strongly — UIKit keeps only weak delegate references. */
private var pickerDelegate: PickerDelegate? = null
private var filesDelegate: FilesDelegate? = null
private var photoDelegate: PhotoDelegate? = null
private var cameraDelegate: CameraDelegate? = null

private class CameraDelegate(private val callback: (FilePickResult) -> Unit) : NSObject(),
    UIImagePickerControllerDelegateProtocol, UINavigationControllerDelegateProtocol {
    override fun imagePickerController(picker: UIImagePickerController, didFinishPickingMediaWithInfo: Map<Any?, *>) {
        val image = didFinishPickingMediaWithInfo[UIImagePickerControllerOriginalImage] as? UIImage
        picker.dismissViewControllerAnimated(true, completion = null)
        cameraDelegate = null
        CoroutineScope(Dispatchers.Default).launch {
            val result = runCatching {
                val data = image?.let { UIImageJPEGRepresentation(it, 0.9) } ?: error("Could not read the photo.")
                attachmentSizeError("photo.jpg", data.length.toLong())?.let { error(it) }
                FilePickResult(listOf(PickedFile("photo-${NSUUID().UUIDString}.jpg", data.toByteArray())))
            }.getOrElse { FilePickResult(errors = listOf(it.message ?: "Could not read the photo.")) }
            callback(result)
        }
    }
    override fun imagePickerControllerDidCancel(picker: UIImagePickerController) {
        picker.dismissViewControllerAnimated(true, completion = null)
        cameraDelegate = null
        callback(FilePickResult())
    }
}

private class PhotoDelegate(private val callback: (FilePickResult) -> Unit) : NSObject(), PHPickerViewControllerDelegateProtocol {
    override fun picker(picker: PHPickerViewController, didFinishPicking: List<*>) {
        picker.dismissViewControllerAnimated(true, completion = null)
        photoDelegate = null
        CoroutineScope(Dispatchers.Default).launch {
            val files = mutableListOf<PickedFile>()
            val errors = mutableListOf<String>()
            var total = 0
            for (result in didFinishPicking.filterIsInstance<PHPickerResult>().take(MAX_ATTACHMENT_COUNT)) {
                val file = suspendCancellableCoroutine<FilePickResult> { continuation ->
                    result.itemProvider.loadFileRepresentationForTypeIdentifier(UTTypeImage.identifier) { url, _ ->
                        val loaded = runCatching {
                            val source = url ?: error("Could not load this photo from the library.")
                            val name = source.lastPathComponent ?: "photo.jpg"
                            val handle = NSFileHandle.fileHandleForReadingFromURL(source, error = null) ?: error("Cannot open $name.")
                            val budget = minOf(MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BATCH_BYTES - total)
                            val data = try { handle.readDataOfLength((budget + 1).toULong()) } finally { handle.closeFile() }
                            check(data.length <= budget.toULong()) { "$name exceeds the file or 50 MiB selection limit." }
                            attachmentSizeError(name, data.length.toLong())?.let { error(it) }
                            FilePickResult(listOf(pickedPhoto(name, data, budget)))
                        }.getOrElse { FilePickResult(errors = listOf(it.message ?: "Could not read the photo.")) }
                        if (continuation.isActive) continuation.resume(loaded)
                    }
                }
                files += file.files
                total += file.files.sumOf { it.bytes.size }
                errors += file.errors
            }
            callback(FilePickResult(files, errors))
        }
    }
}

private class FilesDelegate(private val onResult: (FilePickResult) -> Unit) : NSObject(), UIDocumentPickerDelegateProtocol {
    override fun documentPicker(controller: UIDocumentPickerViewController, didPickDocumentsAtURLs: List<*>) {
        val urls = didPickDocumentsAtURLs.filterIsInstance<NSURL>()
        filesDelegate = null
        CoroutineScope(Dispatchers.Default).launch {
            val files = mutableListOf<PickedFile>()
            val errors = mutableListOf<String>()
            var total = 0
            if (urls.size > MAX_ATTACHMENT_COUNT) errors += "Select at most $MAX_ATTACHMENT_COUNT files at once."
            for (url in urls.take(MAX_ATTACHMENT_COUNT)) {
                val name = url.lastPathComponent ?: "picked.bin"
                val scoped = url.startAccessingSecurityScopedResource()
                try {
                    runCatching {
                        val handle = NSFileHandle.fileHandleForReadingFromURL(url, error = null)
                            ?: error("Cannot open $name.")
                        val budget = minOf(MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BATCH_BYTES - total)
                        val data = try { handle.readDataOfLength((budget + 1).toULong()) } finally { handle.closeFile() }
                        check(data.length <= budget.toULong()) { "$name exceeds the file or 50 MiB selection limit." }
                        attachmentSizeError(name, data.length.toLong())?.let { error(it) }
                        val bytes = data.toByteArray()
                        total += bytes.size
                        files += PickedFile(name, bytes)
                    }.onFailure { errors += it.message ?: "Cannot read $name." }
                } finally { if (scoped) url.stopAccessingSecurityScopedResource() }
            }
            onResult(FilePickResult(files, errors))
        }
    }

    override fun documentPickerWasCancelled(controller: UIDocumentPickerViewController) {
        filesDelegate = null
        onResult(FilePickResult())
    }
}

private class PickerDelegate(
    private val onResult: (PickedFile?) -> Unit,
) : NSObject(), UIDocumentPickerDelegateProtocol {
    override fun documentPicker(
        controller: UIDocumentPickerViewController,
        didPickDocumentsAtURLs: List<*>,
    ) {
        val url = didPickDocumentsAtURLs.firstOrNull() as? NSURL
        if (url == null) {
            onResult(null)
            pickerDelegate = null
            return
        }
        pickerDelegate = null
        CoroutineScope(Dispatchers.Default).launch {
            val scoped = url.startAccessingSecurityScopedResource()
            val result = try {
                runCatching {
                    val name = url.lastPathComponent ?: "picked.bin"
                    val handle = NSFileHandle.fileHandleForReadingFromURL(url, error = null) ?: error("Cannot open $name.")
                    val data = try { handle.readDataOfLength((MAX_ATTACHMENT_BYTES + 1).toULong()) } finally { handle.closeFile() }
                    attachmentSizeError(name, data.length.toLong())?.let { error(it) }
                    PickedFile(name, data.toByteArray())
                }.getOrNull()
            } finally {
                if (scoped) url.stopAccessingSecurityScopedResource()
            }
            onResult(result)
        }
    }

    override fun documentPickerWasCancelled(controller: UIDocumentPickerViewController) {
        onResult(null)
        pickerDelegate = null
    }
}

private fun topController(): UIViewController? {
    var top = UIApplication.sharedApplication.keyWindow?.rootViewController
    while (top?.presentedViewController != null) top = top.presentedViewController
    return top
}

actual object Media {
    actual fun pickImages(onResult: (FilePickResult) -> Unit) {
        val controller = topController()
        if (controller == null || photoDelegate != null) { onResult(FilePickResult(errors = listOf("Photo picker unavailable."))); return }
        val config = PHPickerConfiguration().apply {
            selectionLimit = MAX_ATTACHMENT_COUNT.toLong()
            filter = PHPickerFilter.imagesFilter
        }
        val picker = PHPickerViewController(config)
        val delegate = PhotoDelegate(onResult)
        photoDelegate = delegate
        picker.delegate = delegate
        controller.presentViewController(picker, animated = true, completion = null)
    }

    actual fun takePhoto(onResult: (FilePickResult) -> Unit) {
        val controller = topController()
        if (controller == null || cameraDelegate != null || !UIImagePickerController.isSourceTypeAvailable(UIImagePickerControllerSourceTypeCamera)) {
            onResult(FilePickResult(errors = listOf("Camera unavailable."))); return
        }
        val picker = UIImagePickerController().apply { sourceType = UIImagePickerControllerSourceTypeCamera }
        val delegate = CameraDelegate(onResult)
        cameraDelegate = delegate
        picker.delegate = delegate
        controller.presentViewController(picker, animated = true, completion = null)
    }
    actual fun pickFiles(onResult: (FilePickResult) -> Unit) {
        if (filesDelegate != null) { onResult(FilePickResult(errors = listOf("A file picker is already open."))); return }
        val controller = topController()
        if (controller == null) { onResult(FilePickResult(errors = listOf("File picker unavailable."))); return }
        val picker = UIDocumentPickerViewController(forOpeningContentTypes = listOf(UTTypeItem))
        picker.allowsMultipleSelection = true
        val delegate = FilesDelegate(onResult)
        filesDelegate = delegate
        picker.delegate = delegate
        controller.presentViewController(picker, animated = true, completion = null)
    }

    private var player: AVAudioPlayer? = null
    private var playerDelegate: PlaybackDelegate? = null
    private var recorder: AVAudioRecorder? = null
    private var recordUrl: NSURL? = null
    private var videoStop: (() -> Unit)? = null

    private class PlaybackDelegate(private val finish: () -> Unit) : NSObject(), AVAudioPlayerDelegateProtocol {
        override fun audioPlayerDidFinishPlaying(player: AVAudioPlayer, successfully: Boolean) = finish()
        override fun audioPlayerDecodeErrorDidOccur(player: AVAudioPlayer, error: NSError?) = finish()
    }

    private fun present(types: List<*>, onResult: (PickedFile?) -> Unit) {
        val picker = UIDocumentPickerViewController(forOpeningContentTypes = types)
        val delegate = PickerDelegate(onResult)
        pickerDelegate = delegate
        picker.delegate = delegate
        val controller = topController()
        if (controller == null) { pickerDelegate = null; onResult(null); return }
        controller.presentViewController(picker, animated = true, completion = null)
    }

    actual fun pickAudio(onResult: (PickedFile?) -> Unit) = present(listOf(UTTypeAudio), onResult)
    actual fun listCallRecordings(onResult: (List<RecordingMeta>) -> Unit) {
        onResult(emptyList()) // no call-recording store on this platform
    }

    actual fun loadRecording(id: String, name: String, onResult: (PickedFile?) -> Unit) {
        onResult(null)
    }

    actual fun pickImage(onResult: (PickedFile?) -> Unit) = present(listOf(UTTypeImage), onResult)

    private fun stopVideoPlayback() {
        val stop = videoStop ?: return
        videoStop = null
        stop()
        if (recorder == null && player == null) AVAudioSession.sharedInstance().setActive(false, error = null)
    }

    internal fun beginVideoPlayback(onStop: () -> Unit): Boolean {
        if (!preparePlaybackSession()) return false
        videoStop = onStop
        return true
    }

    internal fun finishVideoPlayback(onStop: () -> Unit) {
        if (videoStop !== onStop) return
        videoStop = null
        if (recorder == null && player == null) AVAudioSession.sharedInstance().setActive(false, error = null)
    }

    private fun preparePlaybackSession(): Boolean {
        if (recorder != null || VoicePresentation.state.value.active) return false
        stopVideoPlayback()
        stopAudio()
        val session = AVAudioSession.sharedInstance()
        return session.setCategory(AVAudioSessionCategoryPlayback, error = null) &&
            session.setActive(true, error = null)
    }

    actual fun playAudio(bytes: ByteArray, onDone: () -> Unit) {
        // An artifact tap must not replace a microphone session in progress.
        if (!preparePlaybackSession()) {
            onDone()
            return
        }
        val data = bytes.usePinnedData()
        player = runCatching { AVAudioPlayer(data = data, error = null) }.getOrNull()
        playerDelegate = PlaybackDelegate { stopAudio(); onDone() }
        player?.delegate = playerDelegate
        if (player?.play() != true) {
            stopAudio()
            AVAudioSession.sharedInstance().setActive(false, error = null)
            onDone()
        }
    }

    actual fun stopAudio() {
        val hadPlayer = player != null
        player?.stop()
        player?.delegate = null
        player = null
        playerDelegate = null
        if (hadPlayer && recorder == null) AVAudioSession.sharedInstance().setActive(false, error = null)
    }

    actual fun startRecording(): Boolean {
        if (VoicePresentation.state.value.active) return false
        val session = AVAudioSession.sharedInstance()
        if (session.recordPermission != AVAudioSessionRecordPermissionGranted) {
            // Permission is not an instruction to record. The human taps again
            // after granting it; never start a microphone asynchronously.
            session.requestRecordPermission { }
            return false
        }
        if (recorder != null) return true
        stopVideoPlayback()
        stopAudio()
        return runCatching {
            check(session.setCategory(AVAudioSessionCategoryRecord, error = null))
            check(session.setActive(true, error = null))
            val url = NSURL.fileURLWithPath(NSTemporaryDirectory() + "tiller-dictation-${NSUUID().UUIDString}.m4a")
            recordUrl = url
            val rec = AVAudioRecorder(url, mapOf(
                AVFormatIDKey to kAudioFormatMPEG4AAC,
                AVSampleRateKey to 44100.0,
                AVNumberOfChannelsKey to 1,
                AVEncoderBitRateKey to 96000,
            ), error = null)
            recorder = rec
            rec.meteringEnabled = true
            check(rec.prepareToRecord() && rec.record())
            true
        }.getOrElse { stopRecording(); false }
    }

    actual fun recordingLevel(): Float {
        val rec = recorder ?: return 0f
        rec.updateMeters()
        return 10.0.pow(rec.peakPowerForChannel(0u).toDouble() / 20.0).toFloat()
    }

    actual fun stopRecording(): ByteArray? {
        val hadRecorder = recorder != null || recordUrl != null
        recorder?.stop()
        recorder = null
        val url = recordUrl
        recordUrl = null
        return try {
            url?.let { NSData.dataWithContentsOfURL(it)?.toByteArray()?.takeIf { bytes -> bytes.isNotEmpty() } }
        } finally {
            if (url != null) NSFileManager.defaultManager.removeItemAtURL(url, error = null)
            if (hadRecorder) AVAudioSession.sharedInstance().setActive(false, error = null)
        }
    }
}

private fun ByteArray.usePinnedData(): NSData {
    if (isEmpty()) return NSData()
    return usePinned { pinned ->
        NSData.create(bytes = pinned.addressOf(0), length = size.toULong())
    }
}
