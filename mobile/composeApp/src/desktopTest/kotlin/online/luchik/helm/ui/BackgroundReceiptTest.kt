package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class BackgroundReceiptTest {
    @Test fun parsesOnlyKnownMachineReceipts() {
        val header = "[Background job proc_abc123]\n"
        assertEquals("finished", backgroundReceipt(header + "Background process finished (exit 0). Details\n\nOutput:\nDone")?.state)
        assertEquals("failed", backgroundReceipt(header + "Background process failed (exit 1). Details")?.state)
        assertEquals("interrupted", backgroundReceipt(header + "Tracking was interrupted; Details")?.state)
        assertNull(backgroundReceipt("Normal reply"))
        assertNull(backgroundReceipt(header + "Made up status"))
    }
}
