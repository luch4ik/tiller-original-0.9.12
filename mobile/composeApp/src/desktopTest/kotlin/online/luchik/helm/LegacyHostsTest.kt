package online.luchik.helm

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class LegacyHostsTest {
    @Test
    fun lapsedLuchikHelmUrlsMoveToCapsolvKeepingPathAndScheme() {
        assertEquals("https://tiller.example.invalid", migrateLegacyHelmUrl("https://tiller.legacy.example.invalid"))
        assertEquals("https://tiller.example.invalid/", migrateLegacyHelmUrl("https://tiller.legacy.example.invalid/"))
        assertEquals("https://tiller-vps.example.invalid/x?y=1", migrateLegacyHelmUrl(" https://TILLER-VPS.legacy.example.invalid/x?y=1 "))
        assertEquals("https://gf.example.invalid", migrateLegacyHelmUrl("https://gf.legacy.example.invalid"))
        assertEquals("https://leon.example.invalid:8443", migrateLegacyHelmUrl("https://leon.legacy.example.invalid:8443"))
    }

    @Test
    fun everythingElseIsLeftAlone() {
        assertNull(migrateLegacyHelmUrl(null))
        assertNull(migrateLegacyHelmUrl("https://tiller.example.invalid"))
        assertNull(migrateLegacyHelmUrl("http://127.0.0.1:4173"))
        assertNull(migrateLegacyHelmUrl("https://legacy.example.invalid"))
        assertNull(migrateLegacyHelmUrl("https://evil.tiller.legacy.example.invalid"))
        assertNull(migrateLegacyHelmUrl("https://tiller.legacy.example.invalid.evil.test"))
    }

    @Test
    fun onlyTheHelmUrlKeyMigratesAndItPersistsOnce() {
        val writes = mutableListOf<String>()
        assertEquals("https://tiller.example.invalid", migratedHelmUrl("url", "https://tiller.legacy.example.invalid") { writes += it })
        assertEquals("https://tiller.legacy.example.invalid", migratedHelmUrl("token", "https://tiller.legacy.example.invalid") { writes += it })
        assertEquals("https://tiller.example.invalid", migratedHelmUrl("url", "https://tiller.example.invalid") { writes += it })
        assertEquals(listOf("https://tiller.example.invalid"), writes)
    }
}
