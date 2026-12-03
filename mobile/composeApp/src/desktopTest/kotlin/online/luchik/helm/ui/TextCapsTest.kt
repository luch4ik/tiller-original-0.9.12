package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** Display caps that stand between a 4.5 MB single-line command output and Android text layout. */
class TextCapsTest {
    @Test fun shortTextIsReturnedUntouched() {
        val text = "ls -la\ntotal 12\ndrwxr-xr-x  2 nvx nvx 4096 .\n"
        val capped = capForDisplay(text)
        assertSame(text, capped.text)
        assertFalse(capped.capped)
        assertEquals(0, capped.hiddenChars)
        assertEquals(0, capped.hiddenLines)
    }

    @Test fun oneEnormousLineIsCappedHeadAndTail() {
        val text = buildString { repeat(100_000) { append('a' + (it % 26)) } }
        val capped = capForDisplay(text, maxChars = 16_000, maxLines = 400)
        assertTrue(capped.capped)
        assertTrue(capped.text.length <= 16_000 + 64, "shown ${capped.text.length} chars")
        assertEquals(100_000 - 16_000, capped.hiddenChars)
        assertEquals(0, capped.hiddenLines)
        assertTrue(capped.text.startsWith(text.take(9_600)), "head kept")
        assertTrue(capped.text.endsWith(text.takeLast(6_400)), "tail kept")
        assertTrue(capped.text.contains("⋯ 83 KB hidden"), capped.text.lines().first { it.startsWith("⋯") })
        assertFalse(capped.text.contains("more line"))
    }

    @Test fun manyLinesAreCappedWithAnHonestLineCount() {
        val text = (1..1000).joinToString("\n") { "line $it" }
        val capped = capForDisplay(text, maxChars = 16_000, maxLines = 400)
        assertTrue(capped.capped)
        assertEquals(600, capped.hiddenLines)
        val shownLines = capped.text.split('\n')
        assertEquals(401, shownLines.size) // 240 head + marker + 160 tail
        assertEquals("line 1", shownLines.first())
        assertEquals("line 240", shownLines[239])
        assertTrue(shownLines[240].startsWith("⋯ 600 more lines / "), shownLines[240])
        assertEquals("line 841", shownLines[241])
        assertEquals("line 1000", shownLines.last())
        // shown = head + marker + '\n' + tail, so what is missing is exactly hiddenChars.
        assertEquals(capped.hiddenChars, text.length - (capped.text.length - shownLines[240].length - 1))
    }

    @Test fun showAllStillHitsTheHardCeiling() {
        val text = buildString { repeat(EVIDENCE_HARD_CAP_CHARS + 10_000) { append('x') } }
        val capped = capForDisplay(text, maxChars = EVIDENCE_HARD_CAP_CHARS, maxLines = Int.MAX_VALUE)
        assertTrue(capped.capped)
        assertTrue(capped.text.length <= EVIDENCE_HARD_CAP_CHARS + 64)
        assertEquals(10_000, capped.hiddenChars)
    }

    @Test fun lineHelpersAvoidMaterialisingLines() {
        assertEquals(0, countLines(""))
        assertEquals(1, countLines("one"))
        assertEquals(3, countLines("a\nb\nc"))
        assertEquals("c", lastNonBlankLine("a\nb\nc\n\n   \n"))
        assertEquals(null, lastNonBlankLine("\n  \n"))
        assertEquals("d\ne", tailLines("a\nb\nc\nd\ne", 2))
        assertEquals("a\nb", tailLines("a\nb", 5))
    }
}
