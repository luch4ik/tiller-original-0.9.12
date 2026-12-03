package online.luchik.helm.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import online.luchik.helm.Media
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.MediaFetchResult

enum class ArtifactKind { Image, Video, Audio, Model3d, Text, File }

data class ArtifactSpec(
    val kind: ArtifactKind,
    val fileName: String,
    val extension: String,
)

private val IMAGE_EXTENSIONS = setOf("png", "jpg", "jpeg", "webp", "gif", "avif", "apng", "bmp", "heic", "heif")
private val VIDEO_EXTENSIONS = setOf("mp4", "webm", "mov", "m4v")
private val AUDIO_EXTENSIONS = setOf("mp3", "m4a", "aac", "wav", "ogg", "opus", "flac")
private val MODEL_EXTENSIONS = setOf("glb", "gltf")
private val TEXT_EXTENSIONS = setOf(
    "txt", "md", "markdown", "json", "jsonl", "yaml", "yml", "toml", "xml", "csv", "tsv", "svg",
    "kt", "kts", "java", "swift", "js", "jsx", "ts", "tsx", "css", "html", "sh", "zsh",
    "py", "rb", "rs", "go", "c", "h", "cpp", "hpp", "sql", "log", "diff", "patch",
)

/** Pure routing used by both hydrated Codex items and Tiller generation rows. */
fun artifactSpec(path: String, kindHint: String? = null): ArtifactSpec {
    val clean = path.substringBefore('?').substringBefore('#')
    val fileName = if (clean.startsWith("/hermes-media/")) "Generated media." + clean.substringAfterLast('.')
        else clean.substringAfterLast('/').substringAfterLast('\\').ifBlank { "artifact" }
    val extension = fileName.substringAfterLast('.', "").lowercase()
    val hinted = when (kindHint?.lowercase()?.trim()) {
        "image", "photo", "screenshot" -> ArtifactKind.Image
        "video", "movie" -> ArtifactKind.Video
        "speech", "audio", "sound" -> ArtifactKind.Audio
        "model", "model3d", "3d", "glb", "gltf" -> ArtifactKind.Model3d
        "text", "code" -> ArtifactKind.Text
        "file", "artifact" -> ArtifactKind.File
        else -> null
    }
    val inferred = when (extension) {
        in IMAGE_EXTENSIONS -> ArtifactKind.Image
        in VIDEO_EXTENSIONS -> ArtifactKind.Video
        in AUDIO_EXTENSIONS -> ArtifactKind.Audio
        in MODEL_EXTENSIONS -> ArtifactKind.Model3d
        in TEXT_EXTENSIONS -> ArtifactKind.Text
        else -> ArtifactKind.File
    }
    return ArtifactSpec(hinted ?: inferred, fileName, extension)
}

/**
 * What `/api/fs/media` serves from a host path: media only (images, video,
 * audio, glTF). A document or archive named in prose is a path to copy
 * (Markdown.kt), never a preview card that can only answer 415.
 */
private const val MEDIA_EXT = "png|jpe?g|webp|gif|avif|apng|bmp|heic|heif|mp4|webm|mov|m4v|mp3|m4a|aac|wav|flac|ogg|opus|glb|gltf"
private val MENTIONED_ARTIFACT = Regex("\\.(?:$MEDIA_EXT)$", RegexOption.IGNORE_CASE)

/** Media the helm can preview: a host media file, a Hermes ref, or an inline (base64-only) image ref. */
fun isMediaArtifact(path: String): Boolean =
    path.startsWith("/hermes-media/") || MENTIONED_ARTIFACT.containsMatchIn(path.substringBefore('?').substringBefore('#'))

/** The helm's upload store serves any file type it indexed (an attached PDF or zip). */
private val UPLOADED_FILE = Regex("/uploads/[^/]+$")

/** What the media route will answer for: media, or a file in the upload store. */
fun isServableArtifact(path: String): Boolean = isMediaArtifact(path) || UPLOADED_FILE.containsMatchIn(path)

/**
 * Hermes media, mirrored from server/src/hermesMedia.ts: the gateway's
 * generation caches, editing-job folders and published files, by kind. The
 * gateway serves `~/served-files` at `/files/` on its public host, so a bare
 * `https://hermes.example.invalid/files/clip.mp4` in prose is the same file. Older
 * transcripts carry the lapsed `hermes.legacy.example.invalid` host; both are accepted.
 */
private const val HERMES_MEDIA_EXT = "png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mp3|m4a|aac|wav|ogg|opus|flac"
internal val HERMES_FILES_HOSTS = listOf("https://hermes.example.invalid/files/", "https://hermes.legacy.example.invalid/files/")
private val HERMES_FILES_HOST = "(?:" + HERMES_FILES_HOSTS.joinToString("|") { Regex.escape(it) } + ")"
private val HERMES_IMAGE_PATH = Regex(
    "^/[A-Za-z0-9_./-]+/(?:\\.hermes/cache/images|\\.hermes/work|served-files)/.+\\.(?:png|jpe?g|webp|gif|avif)$",
    RegexOption.IGNORE_CASE,
)
private val HERMES_VIDEO_PATH = Regex(
    "^/[A-Za-z0-9_./-]+/(?:\\.hermes/cache/videos|\\.hermes/work|served-files)/.+\\.(?:mp4|webm|mov|m4v)$",
    RegexOption.IGNORE_CASE,
)
private val HERMES_AUDIO_PATH = Regex(
    "^/[A-Za-z0-9_./-]+/(?:\\.hermes/cache/audio|\\.hermes/cache/tts|\\.hermes/work|served-files)/.+\\.(?:mp3|m4a|aac|wav|ogg|opus|flac)$",
    RegexOption.IGNORE_CASE,
)
private val HERMES_FILES_URL = Regex(
    "^" + HERMES_FILES_HOST + "([A-Za-z0-9_./-]+\\.(?:$HERMES_MEDIA_EXT))$",
    RegexOption.IGNORE_CASE,
)
/** Bare gateway file URLs in prose; a query string means it is not a plain file. */
private val MEDIA_TAG_PATH = Regex("MEDIA:(/[^\\s<>\"']+)")
private val HERMES_FILES_URL_IN_TEXT = Regex(
    HERMES_FILES_HOST + "[A-Za-z0-9_./-]+\\.(?:$HERMES_MEDIA_EXT)(?![\\w/?#])",
    RegexOption.IGNORE_CASE,
)

private fun isHermesMediaSource(path: String): Boolean =
    HERMES_IMAGE_PATH.matches(path) || HERMES_VIDEO_PATH.matches(path) || HERMES_AUDIO_PATH.matches(path)

/** The gateway's own absolute path for one of its published-file URLs; anything else unchanged. */
internal fun hermesServedFilePath(value: String): String =
    HERMES_FILES_URL.matchEntire(value)?.let { "/root/served-files/" + it.groupValues[1] } ?: value
private val MD_LINK_PATH = Regex("\\]\\((file://[^)\\n]+|/[^)\\n]+)\\)")
private val BACKTICK_PATH = Regex("`(file://[^`\\n]+|/[^`\\n]+)`")
private val BARE_MEDIA_PATH = Regex(
    "(?:^|\\s|\\(|\\[|\\{|\"|')((?:file://)?/[^\\s<>\\\"'`)]+\\.(?:$MEDIA_EXT))(?=$|[\\s)\\]}\"'.,;:!?])",
    setOf(RegexOption.IGNORE_CASE, RegexOption.MULTILINE),
)
private val PATH_KEY = Regex("^(path|savedPath|filePath|outputPath|outputFile|uri|url)$", RegexOption.IGNORE_CASE)
private val TEXT_KEY = Regex("^(text|output_hint|message)$", RegexOption.IGNORE_CASE)

/** Same-host paths only: remote URLs never cross the privileged media route. */
fun normalizeArtifactPath(value: String?): String? {
    var candidate = value?.trim()?.trimStart('`', '\'', '"', '<')
        ?.trimEnd('`', '\'', '"', '>', ',', ';', ':', '.', '!', '?')
        ?: return null
    if (candidate.isBlank() || candidate.length > 4096 || candidate.any { it == '\u0000' || it == '\r' || it == '\n' }) {
        return null
    }
    candidate = hermesServedFilePath(candidate)
    if (candidate.startsWith("file://")) {
        // A file URL is percent-encoded (`My%20Shots`); the media route wants the path itself.
        candidate = when {
            candidate.startsWith("file://localhost/") -> percentDecode(candidate.removePrefix("file://localhost"))
            candidate.startsWith("file:///") -> percentDecode(candidate.removePrefix("file://"))
            else -> return null
        }
    }
    if (isHermesMediaSource(candidate) && candidate.split('/').none { it == ".." }) {
        return "/hermes-media/" + kotlin.io.encoding.Base64.UrlSafe.encode(candidate.encodeToByteArray()).trimEnd('=') +
            "." + candidate.substringAfterLast('.').lowercase()
    }
    return candidate.takeIf { it.startsWith('/') && !it.startsWith("//") && it.split('/').none { segment -> segment == ".." } }
}

/** Recognized local file mentions in assistant prose become bounded previews. */
fun extractArtifactPathsFromText(text: String, cap: Int = 6): List<String> {
    val found = LinkedHashSet<String>()
    fun add(raw: String) {
        val normalized = normalizeArtifactPath(raw) ?: return
        if (isServableArtifact(normalized)) found += normalized
    }
    MD_LINK_PATH.findAll(text).forEach { add(it.groupValues[1]) }
    BACKTICK_PATH.findAll(text).forEach { add(it.groupValues[1]) }
    BARE_MEDIA_PATH.findAll(text).forEach { add(it.groupValues[1]) }
    // The sealed message already reads `[Video](/hermes-media/…)`; while it streams,
    // the agent's own gateway file URL maps to the same ref.
    HERMES_FILES_URL_IN_TEXT.findAll(text).forEach { add(it.value) }
    // Hermes stills arrive as `MEDIA:/root/.hermes/work/…/x.jpg` lines (gateway 2026-09-20).
    MEDIA_TAG_PATH.findAll(text).forEach { add(it.groupValues[1]) }
    return found.take(cap)
}

/**
 * Pull explicit path fields from tool payloads without interpreting arbitrary
 * HTML/JSON as markup. Traversal and output are capped for hostile tool data.
 */
fun extractStructuredArtifactPaths(
    root: JsonElement?,
    allowUnknown: Boolean = true,
    cap: Int = 6,
): List<String> {
    val found = LinkedHashSet<String>()
    var visited = 0
    fun walk(value: JsonElement?, key: String = "", depth: Int = 0) {
        if (value == null || found.size >= cap || visited++ > 300 || depth > 6) return
        when (value) {
            is JsonPrimitive -> if (value.isString) {
                when {
                    PATH_KEY.matches(key) -> {
                        // `allowUnknown` admits Tiller's own refs whose names carry no extension; any other
                        // non-media file is refused by the media route, so it is not offered as a preview.
                        val path = normalizeArtifactPath(value.content)
                        if (path != null && (isServableArtifact(path) || (allowUnknown && path.startsWith("/hermes-media/")))) found += path
                    }
                    TEXT_KEY.matches(key) -> {
                        found += extractArtifactPathsFromText(value.content, cap - found.size)
                    }
                }
            }
            is JsonArray -> value.forEach { walk(it, key, depth + 1) }
            is JsonObject -> value.forEach { (childKey, child) -> walk(child, childKey, depth + 1) }
        }
    }
    walk(root)
    return found.take(cap)
}

/**
 * Media a command says it made: "Saved screenshot to /tmp/shot.png",
 * "Output #0, mp4, to '/tmp/out.mp4'", "wrote → /x.webp". A listing (`ls`,
 * `find`) names files without saying it made them, so it shows nothing.
 * Mirrored from web/src/lib/artifacts.ts `commandOutputMedia`.
 */
private val MADE = Regex(
    "\\b(?:sav(?:e|ed|ing)|wr(?:ote|itten|iting)|creat(?:ed|ing)|export(?:ed|ing)|render(?:ed|ing)|generat(?:ed|ing)|" +
        "captur(?:ed|ing)|screenshot|record(?:ed|ing)|download(?:ed|ing)|output|stored|encoded|converted)\\b|→|->|=>",
    RegexOption.IGNORE_CASE,
)

fun commandOutputMedia(output: String, cap: Int = 3): List<String> {
    if (output.isEmpty() || !output.contains('/')) return emptyList()
    val found = LinkedHashSet<String>()
    val text = if (output.length > 200_000) output.takeLast(200_000) else output
    for (line in text.lineSequence()) {
        if (line.length > 2000 || !MADE.containsMatchIn(line)) continue
        found += extractArtifactPathsFromText(line, cap)
        if (found.size >= cap) break
    }
    return found.take(cap)
}

data class ModelSupport(val supported: Boolean, val reason: String? = null)

/**
 * The authenticated media route returns one file. GLB is therefore fully
 * supported; JSON glTF is supported only when all resource URIs are embedded.
 */
fun modelSupport(spec: ArtifactSpec, bytes: ByteArray): ModelSupport {
    if (spec.extension == "glb") {
        val magic = bytes.size >= 12 && bytes[0] == 'g'.code.toByte() &&
            bytes[1] == 'l'.code.toByte() && bytes[2] == 'T'.code.toByte() &&
            bytes[3] == 'F'.code.toByte()
        return if (magic) ModelSupport(true)
        else ModelSupport(false, "This file is not a valid binary glTF model.")
    }
    if (spec.extension != "gltf") {
        return ModelSupport(false, "Only GLB and glTF 2.0 models can be previewed.")
    }
    val root = runCatching { Json.parseToJsonElement(bytes.decodeToString()) }.getOrNull()
        ?: return ModelSupport(false, "This glTF JSON could not be read.")
    val external = mutableListOf<String>()
    fun visit(element: JsonElement) {
        when (element) {
            is JsonObject -> element.forEach { (key, value) ->
                if (key == "uri" && value is JsonPrimitive && value.isString) {
                    val uri = value.content
                    if (!uri.startsWith("data:", ignoreCase = true)) external += uri
                } else {
                    visit(value)
                }
            }
            is JsonArray -> element.forEach(::visit)
            else -> Unit
        }
    }
    visit(root)
    return if (external.isEmpty()) ModelSupport(true)
    else ModelSupport(
        false,
        "This glTF references ${external.size} separate file${if (external.size == 1) "" else "s"}; use a self-contained GLB.",
    )
}

private fun capFor(kind: ArtifactKind): Long = when (kind) {
    ArtifactKind.Video -> 64_000_000
    ArtifactKind.Model3d -> 40_000_000
    ArtifactKind.Audio -> 32_000_000
    ArtifactKind.Text -> online.luchik.helm.MAX_ATTACHMENT_BYTES.toLong()
    ArtifactKind.File -> online.luchik.helm.MAX_ATTACHMENT_BYTES.toLong()
    ArtifactKind.Image -> online.luchik.helm.MAX_ATTACHMENT_BYTES.toLong()
}

private fun labelFor(kind: ArtifactKind): String = when (kind) {
    ArtifactKind.Image -> "Image"
    ArtifactKind.Video -> "Video"
    ArtifactKind.Audio -> "Audio"
    ArtifactKind.Model3d -> "3D model"
    ArtifactKind.Text -> "Text"
    ArtifactKind.File -> "File"
}

private fun iconFor(kind: ArtifactKind): Glyph = when (kind) {
    ArtifactKind.Image -> Glyph.Camera
    ArtifactKind.Video -> Glyph.Play
    ArtifactKind.Audio -> Glyph.Speaker
    ArtifactKind.Model3d -> Glyph.Scene
    ArtifactKind.Text, ArtifactKind.File -> Glyph.Folder
}

private enum class ArtifactLoadPhase { Idle, Loading, Loaded, Unavailable }

fun autoLoadArtifact(kind: ArtifactKind): Boolean = kind == ArtifactKind.Image || kind == ArtifactKind.Video

/** Byte-budgeted LRU shared with transcript media — see [BitmapBudget]. */
private object InlineArtifactImageCache {
    fun get(path: String): ImageBitmap? = BitmapBudget.get("artifact:$path")
    fun put(path: String, bitmap: ImageBitmap) = BitmapBudget.put("artifact:$path", bitmap)
}

@Composable
fun InlineArtifact(
    client: HelmClient,
    path: String,
    kindHint: String? = null,
    modifier: Modifier = Modifier,
    /** A freshly generated picture develops out of its plate instead of popping in. */
    revealOnLoad: Boolean = false,
    displayName: String? = null,
    sourceThreadId: String? = LocalArtifactThreadId.current,
    /** Width / height when the row knows it: the image's box is held while it loads, so nothing below jumps. */
    aspectRatio: Float? = null,
) {
    val mediaPath = remember(path, sourceThreadId) { artifactMediaPath(path, sourceThreadId) }
    val cacheKey = client.mediaCacheKey(mediaPath)
    val spec = remember(path, kindHint, displayName) {
        val inferred = artifactSpec(path, kindHint)
        displayName?.takeIf(String::isNotBlank)?.let { inferred.copy(fileName = it) } ?: inferred
    }
    var requested by rememberSaveable(cacheKey, kindHint) { mutableStateOf(autoLoadArtifact(spec.kind)) }
    var attempt by remember(cacheKey, kindHint) { mutableStateOf(0) }
    var failure by remember(cacheKey, kindHint) { mutableStateOf<String?>(null) }
    var bytes by remember(cacheKey, kindHint) { mutableStateOf<ByteArray?>(null) }
    var bitmap by remember(cacheKey, kindHint) {
        mutableStateOf(InlineArtifactImageCache.get(cacheKey).takeIf { spec.kind == ArtifactKind.Image })
    }
    var phase by remember(cacheKey, kindHint) {
        mutableStateOf(
            when {
                bitmap != null -> ArtifactLoadPhase.Loaded
                requested -> ArtifactLoadPhase.Loading
                else -> ArtifactLoadPhase.Idle
            },
        )
    }
    LaunchedEffect(client, mediaPath, spec.kind, requested, attempt) {
        if (!requested) {
            phase = ArtifactLoadPhase.Idle
            return@LaunchedEffect
        }
        if (spec.kind == ArtifactKind.Image && bitmap != null) {
            phase = ArtifactLoadPhase.Loaded
            return@LaunchedEffect
        }

        phase = ArtifactLoadPhase.Loading
        failure = null
        var result = client.fetchMediaResult(mediaPath, capFor(spec.kind))
        // A generated remote file may become visible just after its tool result.
        // Retry only reads, once; never resubmit the generation or user turn.
        if (path.startsWith("/hermes-media/") && result is MediaFetchResult.Unavailable) {
            kotlinx.coroutines.delay(800)
            result = client.fetchMediaResult(mediaPath, capFor(spec.kind))
        }
        if (result is MediaFetchResult.Unavailable) {
            failure = result.message
            phase = ArtifactLoadPhase.Unavailable
            return@LaunchedEffect
        }
        val loaded = (result as MediaFetchResult.Loaded).bytes

        if (spec.kind == ArtifactKind.Image) {
            val decoded = decodeAttachmentBitmap(loaded)
            if (decoded == null) {
                failure = "The file arrived, but this device could not decode the image."
                phase = ArtifactLoadPhase.Unavailable
                return@LaunchedEffect
            }
            InlineArtifactImageCache.put(cacheKey, decoded)
            bitmap = decoded
        }
        bytes = loaded
        phase = ArtifactLoadPhase.Loaded
    }

    val retry = {
        bytes = null
        bitmap = null
        phase = ArtifactLoadPhase.Loading
        requested = true
        attempt += 1
    }
    // Touch zoom for the agent's pictures too (screenshots, generated images,
    // tool output): a tap hands the media and this row's decode to the App
    // root's viewer, as RemoteImage does for the user's own photos.
    val zoom = if (spec.kind == ArtifactKind.Image) LocalMediaZoom.current else null
    val onZoom: (() -> Unit)? = zoom?.let { host -> { host.open(mediaPath, bitmap) } }

    val shape = RoundedCornerShape(10.dp)
    Column(
        modifier
            .padding(vertical = 3.dp)
            .clip(shape)
            // A soft slab, no outline: the design rules forbid rings and card soup, and the
            // transcript's background field already separates it from the text.
            .background(MaterialTheme.colorScheme.surfaceContainerLow.copy(alpha = 0.72f)),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 2.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier.size(24.dp),
                contentAlignment = Alignment.Center,
            ) {
                StrokeIcon(iconFor(spec.kind), MaterialTheme.colorScheme.onSurfaceVariant, 15.dp)
            }
            Spacer(Modifier.width(9.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    spec.fileName,
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        buildString {
                            append(labelFor(spec.kind))
                            bytes?.let { append(" · ${formatBytes(it.size)}") }
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        fontFamily = Fonts.mono(),
                    )
                    ArtifactStatus(phase)
                }
            }
        }

        when (phase) {
            ArtifactLoadPhase.Idle -> ArtifactLoadPrompt(spec) {
                phase = ArtifactLoadPhase.Loading
                requested = true
            }
            ArtifactLoadPhase.Loading ->
                if (spec.kind == ArtifactKind.Image && aspectRatio != null && aspectRatio > 0f) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .aspectRatio(aspectRatio.coerceIn(0.2f, 5f))
                            .shimmer()
                            .background(Palette.Raised),
                    )
                } else ArtifactLoading(spec.kind)
            ArtifactLoadPhase.Unavailable -> ArtifactFailure(
                message = failure ?: "This preview could not be loaded.",
                stateLabel = null,
                retryLabel = "Retry",
                retryContentDescription = "Retry ${spec.fileName}",
                onRetry = retry,
            )
            ArtifactLoadPhase.Loaded -> {
                AnimatedVisibility(
                    visible = true,
                    enter = Motion.enterOrNone(fadeIn() + expandVertically()),
                ) {
                    if (revealOnLoad && spec.kind == ArtifactKind.Image) {
                        online.luchik.helm.ui.fx.DevelopReveal(key = path) { LoadedArtifact(spec, bytes, bitmap, onZoom) }
                    } else {
                        LoadedArtifact(spec, bytes, bitmap, onZoom)
                    }
                }
            }
        }
    }
}

@Composable
private fun LoadedArtifact(spec: ArtifactSpec, bytes: ByteArray?, bitmap: ImageBitmap?, onZoom: (() -> Unit)? = null) {
    if (spec.kind == ArtifactKind.Image) {
        bitmap?.let { loaded ->
            Image(
                bitmap = loaded,
                contentDescription = spec.fileName,
                contentScale = ContentScale.Fit,
                modifier = Modifier.fillMaxWidth().heightIn(min = 72.dp).then(
                    if (onZoom != null) Modifier.pressable(scaleTo = 0.99f, haptic = false) { onZoom() } else Modifier,
                ),
            )
        } ?: ArtifactFailure("This image preview could not be decoded.")
        return
    }

    val loaded = bytes
    if (loaded == null) {
        ArtifactFailure("This preview could not be loaded.")
        return
    }
    when (spec.kind) {
        ArtifactKind.Video -> PlatformVideoArtifact(loaded, spec.fileName, Modifier.fillMaxWidth())
        ArtifactKind.Audio -> AudioArtifact(loaded)
        ArtifactKind.Model3d -> {
            val support = remember(spec, loaded) { modelSupport(spec, loaded) }
            if (support.supported) {
                PlatformModelArtifact(loaded, spec.fileName, Modifier.fillMaxWidth())
            } else {
                ArtifactFailure(support.reason ?: "This model cannot be previewed.")
            }
        }
        ArtifactKind.Text -> Column {
            TextArtifact(loaded)
            BinaryArtifact(loaded, spec.fileName)
        }
        ArtifactKind.File -> BinaryArtifact(loaded, spec.fileName)
        ArtifactKind.Image -> Unit
    }
}

@Composable
private fun ArtifactStatus(phase: ArtifactLoadPhase) {
    when (phase) {
        ArtifactLoadPhase.Idle -> Unit
        ArtifactLoadPhase.Loading -> Text(
            "Loading",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        ArtifactLoadPhase.Unavailable -> Text(
            tr("Interrupted / unavailable"),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        ArtifactLoadPhase.Loaded -> Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier.semantics { stateDescription = "Loaded" },
        ) {
            StrokeIcon(Glyph.Check, Palette.Ok, 11.dp)
            Text(
                tr("Loaded"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun ArtifactLoadPrompt(spec: ArtifactSpec, onLoad: () -> Unit) {
    val action = when (spec.kind) {
        ArtifactKind.Video -> "Load video"
        ArtifactKind.Audio -> "Load audio"
        ArtifactKind.Model3d -> "Open 3D viewer"
        ArtifactKind.Text -> "Read inline"
        else -> "Inspect file"
    }
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .semantics {
                role = Role.Button
                contentDescription = "$action, ${spec.fileName}"
                stateDescription = "Not loaded"
            }
            .pressable { onLoad() }
            .padding(horizontal = 13.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        StrokeIcon(Glyph.Play, MaterialTheme.colorScheme.onSurfaceVariant, 15.dp)
        Spacer(Modifier.width(9.dp))
        Text(tr(action), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurface)
        Spacer(Modifier.weight(1f))
        Text(tr("tap to load"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/**
 * While a media file downloads, its slot shows the ambient shader for that kind
 * of media — the head row above already says "Loading", so no second spinner
 * line. Text and other files keep the quiet shimmer row.
 */
@Composable
internal fun ArtifactLoading(kind: ArtifactKind) {
    val gen = when (kind) {
        ArtifactKind.Image -> online.luchik.helm.state.GenKind.Image
        ArtifactKind.Video -> online.luchik.helm.state.GenKind.Video
        ArtifactKind.Audio -> online.luchik.helm.state.GenKind.Speech
        ArtifactKind.Model3d -> online.luchik.helm.state.GenKind.Model
        ArtifactKind.Text, ArtifactKind.File -> null
    }
    // Off (owner, 2026-09-19 20:1x): no media veil while a file downloads — the quiet row for every kind.
    ArtifactLoading(labelFor(kind))
}

@Composable
internal fun ArtifactLoading(label: String) {
    Row(
        Modifier.fillMaxWidth().height(72.dp).shimmer().padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // RunSpinner, not a bare CircularProgressIndicator: the one busy indicator that honours reduce-motion.
        RunSpinner(size = 16.dp, color = MaterialTheme.colorScheme.onSurfaceVariant, strokeWidth = 2.dp)
        Text("Loading $label…", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
internal fun ArtifactFailure(
    message: String,
    stateLabel: String? = "Unavailable",
    retryLabel: String? = null,
    retryContentDescription: String? = null,
    onRetry: (() -> Unit)? = null,
) {
    // One tight row: the head above already carries the state, so this is the reason and the way out.
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 36.dp)
            .semantics { stateDescription = stateLabel ?: "Interrupted or unavailable" }
            .padding(start = 13.dp, end = 6.dp, top = 2.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            if (stateLabel != null) {
                Text(
                    stateLabel,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
            Text(message, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (onRetry != null && retryLabel != null) {
            Text(
                retryLabel,
                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .semantics {
                        role = Role.Button
                        contentDescription = retryContentDescription ?: retryLabel
                    }
                    .pressable { onRetry() }
                    .padding(horizontal = 6.dp, vertical = 6.dp),
            )
        }
    }
}

@Composable
private fun AudioArtifact(bytes: ByteArray) {
    var playing by remember(bytes) { mutableStateOf(false) }
    val interruption = online.luchik.helm.MediaLifecycle.interruptions
    LaunchedEffect(interruption) { playing = false }
    androidx.compose.runtime.DisposableEffect(bytes) {
        onDispose { if (playing) Media.stopAudio() }
    }
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .semantics {
                role = Role.Button
                stateDescription = if (playing) "Playing" else "Paused"
            }
            .pressable {
                if (playing) {
                    Media.stopAudio()
                    playing = false
                } else {
                    playing = true
                    Media.playAudio(bytes) { playing = false }
                }
            }
            .padding(horizontal = 13.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(34.dp).background(MaterialTheme.colorScheme.surfaceContainerHighest, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            StrokeIcon(if (playing) Glyph.Stop else Glyph.Play, MaterialTheme.colorScheme.onSurfaceVariant, 15.dp)
        }
        Spacer(Modifier.width(10.dp))
        Column {
            Text(tr(if (playing) "Playing" else "Play recording"), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurface)
            Text(tr("On-device playback"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun TextArtifact(bytes: ByteArray) {
    var expanded by rememberSaveable(bytes.contentHashCode()) { mutableStateOf(false) }
    val decoded = remember(bytes) { bytes.decodeToString(endIndex = minOf(bytes.size, 192_000)).replace("\u0000", "�") }
    val cap = if (expanded) 48_000 else 8_000
    val shown = decoded.take(cap)
    Column(
        Modifier
            .fillMaxWidth()
            .let { if (Motion.reduced) it else it.animateContentSize() }
            .background(MaterialTheme.colorScheme.surfaceContainerHighest.copy(alpha = 0.45f))
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Text(
            shown,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            fontFamily = Fonts.mono(),
            fontSize = 11.sp,
            lineHeight = 16.sp,
            maxLines = if (expanded) 180 else 36,
            overflow = TextOverflow.Ellipsis,
        )
        if (decoded.length > 8_000) {
            Text(
                if (expanded) "Show less" else "Show more",
                color = MaterialTheme.colorScheme.onSurface,
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(top = 8.dp).pressable { expanded = !expanded },
            )
        }
    }
}

@Composable
private fun BinaryArtifact(bytes: ByteArray, fileName: String) {
    val exporter = rememberAttachmentExporter()
    val scope = rememberCoroutineScope()
    var busy by remember(bytes, fileName) { mutableStateOf(false) }
    var failure by remember(bytes, fileName) { mutableStateOf<String?>(null) }
    Column(Modifier.fillMaxWidth().padding(horizontal = 13.dp, vertical = 11.dp)) {
        Text("File · ${formatBytes(bytes.size)}", style = MaterialTheme.typography.bodySmall)
        Text(
            if (busy) "Preparing file…" else "Share / save file",
            color = MaterialTheme.colorScheme.onSurface,
            style = MaterialTheme.typography.labelMedium,
            modifier = Modifier.heightIn(min = 44.dp).pressable(enabled = !busy) {
                busy = true
                failure = null
                scope.launch {
                    try { exporter.export(bytes, fileName) }
                    catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
                    catch (error: Exception) { failure = "Could not open file sharing. Try again." }
                    finally { busy = false }
                }
            }.semantics { contentDescription = "Share or save $fileName"; role = Role.Button }.padding(vertical = 12.dp),
        )
        failure?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 11.sp) }
    }
}

private fun formatBytes(bytes: Int): String = formatBytes(bytes.toLong())

private fun formatBytes(bytes: Long): String = when {
    bytes >= 1_000_000 -> "${(bytes / 100_000) / 10.0} MB"
    bytes >= 1_000 -> "${(bytes / 100) / 10.0} KB"
    else -> "$bytes B"
}

@Composable
expect fun PlatformVideoArtifact(bytes: ByteArray, fileName: String, modifier: Modifier = Modifier)

@Composable
expect fun PlatformModelArtifact(bytes: ByteArray, fileName: String, modifier: Modifier = Modifier)
