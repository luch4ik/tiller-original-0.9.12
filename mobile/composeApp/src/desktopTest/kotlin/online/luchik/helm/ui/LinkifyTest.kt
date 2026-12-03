package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Mirrors web/src/lib/linkify.test.ts: the two linkifiers must agree. */
class LinkifyTest {
    private fun links(text: String) = findLinks(text).map {
        when (it) {
            is LinkMatch.Url -> "url:${it.href}"
            is LinkMatch.Path -> "path:${it.path}"
        }
    }

    @Test
    fun schemeUrlsKeepParenthesesAndLoseSentencePunctuation() {
        assertEquals(
            listOf("url:https://en.wikipedia.org/wiki/Tiller_(sailing)", "url:https://github.com/x/y"),
            links("See https://en.wikipedia.org/wiki/Tiller_(sailing). Then (https://github.com/x/y), ok?"),
        )
        assertEquals(listOf("url:http://localhost:4173/?token=abc"), links("dev server at http://localhost:4173/?token=abc"))
        assertEquals("https://x.com/a", trimLink("https://x.com/a…"))
    }

    @Test
    fun wwwAndBareDomainsLinkButFileNamesDoNot() {
        assertEquals(
            listOf("url:https://www.example.com/docs", "url:https://github.com/anthropics/claude-code", "url:https://youtu.be/dQw4w9WgXcQ"),
            links("go to www.example.com/docs or github.com/anthropics/claude-code and youtu.be/dQw4w9WgXcQ"),
        )
        assertEquals(listOf("url:https://ya.ru", "url:https://habr.com", "url:https://яндекс.рф"), links("ya.ru, habr.com and яндекс.рф"))
        for (text in listOf("README.md", "setup.py", "main.rs", "deploy.sh", "Safari.app", "package.json", "Item.tsx", "Node.js",
            "v2.1.282", "e.g. this", "os.path", "socket.io", "archive.zip", "clip.mov", "mail me at nvx@example.com")) {
            assertEquals(emptyList(), links(text), text)
        }
        assertEquals(
            listOf("url:https://socket.io/docs", "url:https://my-app.vercel.app", "url:https://react.dev/learn"),
            links("socket.io/docs and my-app.vercel.app and react.dev/learn"),
        )
    }

    @Test
    fun localPathsButNotApiRoutesOrFractions() {
        assertEquals(
            listOf("path:/home/example/tmp/shot.png", "path:~/notes/todo.md", "path:web/src/lib/linkify.ts"),
            links("Saved /home/example/tmp/shot.png and ~/notes/todo.md; edited web/src/lib/linkify.ts."),
        )
        assertEquals(listOf("path:/home/example/My Shots/a.png"), links("open file:///home/example/My%20Shots/a.png now"))
        for (text in listOf("POST /api/rpc", "GET /api/fs/media", "and/or", "km/h", "1/2", "TCP/IP")) {
            assertTrue(links(text).none { it.startsWith("path:") }, text)
        }
        assertEquals(emptyList(), findLinks("/home/example/x.png", paths = false))
    }

    @Test
    fun codeSpansThatAreOnePathBecomeThatPath() {
        assertEquals("/home/example/My Shots/a.png", (codeSpanTarget("/home/example/My Shots/a.png") as LinkMatch.Path).path)
        assertEquals("https://x.com/a", (codeSpanTarget("https://x.com/a") as LinkMatch.Url).href)
        assertNull(codeSpanTarget("npm test"))
        assertNull(codeSpanTarget("ls /tmp && echo done"))
    }

    @Test
    fun previewUrlsSkipCodePrivateHostsAndDuplicates() {
        val markdown = listOf(
            "Read https://github.com/a/b and https://github.com/a/b again.",
            "```sh", "curl https://api.example.com/v1/x", "```",
            "Not `https://inline.example.com`, not http://192.168.1.10/admin or http://localhost:3000.",
            "Then www.youtube.com/watch?v=dQw4w9WgXcQ, x.com/jack/status/20 and https://four.example.com.",
        ).joinToString("\n")
        assertEquals(
            listOf("https://github.com/a/b", "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://x.com/jack/status/20"),
            previewUrls(markdown),
        )
        assertFalse(privateHost("fcbarcelona.com"))
        assertTrue(privateHost("[fd00::1]"))
        assertTrue(privateHost("10.0.0.5"))
    }

    @Test
    fun relativeAndHomePathsResolveAgainstTheSessionFolder() {
        assertEquals("/home/example/tiller/out/shot.png", resolveLocalPath("out/shot.png", "/home/example/tiller"))
        assertEquals("/home/example/tmp/a.png", resolveLocalPath("~/tmp/a.png", "/home/example/tiller"))
        assertNull(resolveLocalPath("../../../../x.png", "/home"))
    }

    @Test
    fun unfurlMetadataParsesDefensively() {
        val meta = unfurlMetaOf("https://www.youtube.com/watch?v=x", kotlinx.serialization.json.buildJsonObject {
            put("host", kotlinx.serialization.json.JsonPrimitive("youtube.com"))
            put("kind", kotlinx.serialization.json.JsonPrimitive("video"))
            put("title", kotlinx.serialization.json.JsonPrimitive(" Never Gonna Give You Up "))
            put("image", kotlinx.serialization.json.JsonPrimitive("javascript:alert(1)"))
        })!!
        assertEquals("Never Gonna Give You Up", meta.title)
        assertNull(meta.image, "only http(s) images are fetched")
        assertEquals("youtube.com", hostLabel("https://www.youtube.com/watch?v=x"))
        assertEquals("/a b/c", pathLabel("https://x.com/a%20b/c/"))
    }
}
