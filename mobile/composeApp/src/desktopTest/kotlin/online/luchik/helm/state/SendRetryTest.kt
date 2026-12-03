package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class SendRetryTest {
    @Test fun fnv1a64IsStableAndDiscriminating() {
        // Reference vectors for 64-bit FNV-1a.
        assertEquals("cbf29ce484222325", fnv1a64Hex(""))
        assertEquals("af63dc4c8601ec8c", fnv1a64Hex("a"))
        assertEquals(fnv1a64Hex("http://h:1:t-1:hello"), fnv1a64Hex("http://h:1:t-1:hello"))
        assertNotEquals(fnv1a64Hex("http://h:1:t-1:hello"), fnv1a64Hex("http://h:1:t-1:hellp"))
        assertEquals(16, fnv1a64Hex("שלום").length)
    }

    @Test fun persistedMarkerCarriesTheHashNotTheMessage() {
        var stored: String? = null
        val retry = SendRetry({ stored }, { stored = it })
        val signature = "http://helm:1:thread-1:my very private message:[]"
        val first = retry.id(signature) { "m1" }
        assertEquals("m1", first)
        assertFalse(stored!!.contains("private message"))
        assertTrue(stored!!.contains(fnv1a64Hex(signature)))
        // Unknown outcome → the same signature reuses the id, even across a restart.
        assertEquals("m1", retry.id(signature) { "m2" })
        assertEquals("m1", SendRetry({ stored }, { stored = it }).id(signature) { "m3" })
        retry.accepted("m1")
        assertEquals("", stored)
        assertEquals("m4", retry.id(signature) { "m4" })
    }
}
