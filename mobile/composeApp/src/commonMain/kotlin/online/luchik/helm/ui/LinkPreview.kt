package online.luchik.helm.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonObject
import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.str

/**
 * Link previews under a message: title, description, site and picture for
 * its first links (server/src/unfurl.ts: oEmbed for YouTube/X/Vimeo/…, the
 * page's OpenGraph head otherwise). The web client's LinkCard, in Compose.
 *
 * Each card is its final size (72 dp) from the first frame — placeholder,
 * card and no-metadata fallback share one box — so nothing below it moves
 * when metadata lands, or never does.
 */
data class UnfurlMeta(
    val url: String,
    val host: String,
    val kind: String,
    val title: String?,
    val description: String?,
    val siteName: String?,
    val image: String?,
    val favicon: String?,
    val author: String?,
)

internal fun unfurlMetaOf(url: String, value: JsonObject?): UnfurlMeta? {
    value ?: return null
    fun field(name: String) = value.str(name)?.trim()?.takeIf(String::isNotEmpty)
    return UnfurlMeta(
        url = url,
        host = field("host") ?: hostLabel(url),
        kind = field("kind") ?: "page",
        title = field("title"),
        description = field("description"),
        siteName = field("siteName"),
        image = field("image")?.takeIf { it.startsWith("https://") || it.startsWith("http://") },
        favicon = field("favicon")?.takeIf { it.startsWith("https://") || it.startsWith("http://") },
        author = field("author"),
    )
}

internal fun hostLabel(url: String): String =
    url.substringAfter("://").substringBefore('/').substringBefore('?').substringBefore('#').removePrefix("www.")

/** The part of a URL after its host, decoded, for a card that has no title. */
internal fun pathLabel(url: String): String =
    percentDecode(url.substringAfter("://").dropWhile { it != '/' && it != '?' && it != '#' }).trimEnd('/')

/** Previews already fetched this process (bounded, newest last). Read and written on the UI thread. */
private object UnfurlMemory {
    private const val CAP = 300
    private val known = LinkedHashMap<String, UnfurlMeta?>()
    fun has(url: String) = known.containsKey(url)
    fun get(url: String): UnfurlMeta? = known[url]
    fun put(url: String, meta: UnfurlMeta?) {
        known.remove(url)
        known[url] = meta
        while (known.size > CAP) known.remove(known.keys.first())
    }
}

private object PreviewImages {
    fun get(url: String): ImageBitmap? = BitmapBudget.get("unfurl:$url")
    fun put(url: String, bitmap: ImageBitmap) = BitmapBudget.put("unfurl:$url", bitmap)
}

/** Hermes's own published files render as media, not as link cards. */
private fun previewable(href: String) = HERMES_FILES_HOSTS.none(href::startsWith)

@Composable
fun LinkPreviews(client: HelmClient, text: String, modifier: Modifier = Modifier, alignEnd: Boolean = false) {
    val urls = remember(text) { previewUrls(text, cap = 3) { !previewable(it) } }
    if (urls.isEmpty()) return
    Column(
        modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        horizontalAlignment = if (alignEnd) Alignment.End else Alignment.Start,
    ) {
        urls.forEach { url -> LinkPreviewCard(client, url) }
    }
}

@Composable
private fun LinkPreviewCard(client: HelmClient, url: String) {
    var loaded by remember(url) { mutableStateOf(UnfurlMemory.has(url)) }
    var meta by remember(url) { mutableStateOf(UnfurlMemory.get(url)) }
    LaunchedEffect(client, url) {
        if (UnfurlMemory.has(url)) return@LaunchedEffect
        val fetched = unfurlMetaOf(url, client.unfurl(url))
        // A failed request (offline, helm restarting) is asked again next time.
        if (fetched != null) UnfurlMemory.put(url, fetched)
        meta = fetched
        loaded = true
    }
    val picture = meta?.image ?: meta?.favicon
    var bitmap by remember(picture) { mutableStateOf(picture?.let(PreviewImages::get)) }
    LaunchedEffect(client, picture) {
        if (picture == null || bitmap != null) return@LaunchedEffect
        val bytes = client.fetchUnfurlImage(picture) ?: return@LaunchedEffect
        decodeAttachmentBitmap(bytes, maxDimension = 256)?.let { decoded ->
            PreviewImages.put(picture, decoded)
            bitmap = decoded
        }
    }

    val uriHandler = LocalUriHandler.current
    val host = meta?.host ?: hostLabel(url)
    val site = meta?.siteName ?: host
    val title = meta?.title
    val rest = remember(url) { pathLabel(url) }
    val byline = listOfNotNull(site, meta?.author?.takeIf { it != site }).joinToString(" · ")
    val shape = RoundedCornerShape(10.dp)
    Row(
        Modifier
            .widthIn(max = 420.dp)
            .fillMaxWidth()
            .height(72.dp)
            .clip(shape)
            .semantics {
                role = Role.Button
                contentDescription = "Open link: ${title ?: url}"
            }
            .pressable(scaleTo = 0.99f) { runCatching { uriHandler.openUri(url) } }
            .background(Palette.Raised, shape)
            .padding(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(56.dp).clip(RoundedCornerShape(7.dp)).background(Palette.Canvas),
            contentAlignment = Alignment.Center,
        ) {
            val image = bitmap
            when {
                image != null && meta?.image != null -> Image(image, null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                image != null -> Image(image, null, contentScale = ContentScale.Fit, modifier = Modifier.size(28.dp))
                else -> Text(
                    (site.firstOrNull() ?: '↗').uppercase(),
                    color = Palette.TextGhost,
                    fontFamily = Fonts.sans(),
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 20.sp,
                )
            }
            if (meta?.kind == "video" && image != null && meta?.image != null) {
                Box(
                    Modifier.align(Alignment.BottomEnd).padding(4.dp).size(20.dp)
                        .background(Palette.Canvas.copy(alpha = 0.66f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) { StrokeIcon(Glyph.Play, Palette.Text, 9.dp) }
            }
        }
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            if (!loaded) {
                Box(Modifier.fillMaxWidth(0.78f).height(9.dp).shimmer().background(Palette.High, RoundedCornerShape(3.dp)))
                Spacer(Modifier.height(7.dp))
                Box(Modifier.fillMaxWidth(0.52f).height(9.dp).shimmer().background(Palette.High, RoundedCornerShape(3.dp)))
            } else {
                Text(
                    title ?: rest.ifEmpty { host },
                    color = Palette.Text,
                    fontFamily = Fonts.sans(),
                    fontWeight = FontWeight.Medium,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val description = meta?.description ?: if (title != null) rest else ""
                if (description.isNotEmpty()) {
                    Text(
                        description,
                        color = Palette.TextFaint,
                        fontFamily = Fonts.sans(),
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Text(
                byline,
                color = Palette.TextGhost,
                fontFamily = Fonts.mono(),
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
