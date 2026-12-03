package online.luchik.helm.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The link is the only thing the browser hand-off and the native socket transport
 * have in common, so its shape is pinned here rather than rediscovered per
 * platform — the ticket in particular is the sole credential the upgrade gets.
 */
class RealtimeLinkTest {
    @Test
    fun `a real link yields its ticket and thread`() {
        val link = "https://tiller.example/voice.html#ticket=abc123&models=gemini-3.8-live,elevenlabs-agent&thread=hermes-7"
        val parsed = parseRealtimeLink(link)
        assertEquals("https://tiller.example", parsed.base)
        assertEquals("abc123", parsed.ticket)
        assertEquals("hermes-7", parsed.thread)
        assertEquals(listOf("gemini-3.8-live", "elevenlabs-agent"), parsed.models)
    }

    @Test
    fun `encoded values are decoded, not used raw`() {
        // The helm percent-encodes the ticket and the thread id, and a ticket fed
        // to the socket still encoded is refused as unauthorized.
        val link = "https://h.example/voice.html#ticket=a%2Bb%3Dc&thread=hermes%2D9"
        val parsed = parseRealtimeLink(link)
        assertEquals("a+b=c", parsed.ticket)
        assertEquals("hermes-9", parsed.thread)
    }

    @Test
    fun `a link with no fragment has no ticket rather than an empty one`() {
        // An empty string would be sent as a credential and read as a refusal.
        val parsed = parseRealtimeLink("https://h.example/voice.html")
        assertNull(parsed.ticket)
        assertNull(parsed.thread)
        assertEquals(emptyList(), parsed.models)
    }

    @Test
    fun `a call with no thread is legal`() {
        // Starting from a plain chat binds no conversation until the helm answers.
        val parsed = parseRealtimeLink("https://h.example/voice.html#ticket=t1&models=m")
        assertEquals("t1", parsed.ticket)
        assertNull(parsed.thread)
    }

    @Test
    fun `junk in the fragment is ignored, not fatal`() {
        val parsed = parseRealtimeLink("https://h.example/voice.html#&&=x&ticket=t2&novalue&thread=")
        assertEquals("t2", parsed.ticket)
        assertNull(parsed.thread, "an empty thread is the same as none")
    }
}
