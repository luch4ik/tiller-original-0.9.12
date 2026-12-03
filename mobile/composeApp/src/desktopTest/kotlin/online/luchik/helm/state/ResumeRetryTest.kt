package online.luchik.helm.state

import java.io.IOException
import online.luchik.helm.net.HelmError
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ResumeRetryTest {
    @Test
    fun transportAndServerFailuresRetry() {
        assertTrue(isTransientResumeFailure(IOException("Connection reset")))
        assertTrue(isTransientResumeFailure(RuntimeException("Request timeout has expired")))
        assertTrue(isTransientResumeFailure(HelmError("POST /api/rpc → 503")))
        assertTrue(isTransientResumeFailure(HelmError("POST /api/rpc → 502")))
    }

    @Test
    fun refusalsAreFinal() {
        assertFalse(isTransientResumeFailure(HelmError("POST /api/rpc → 401")))
        assertFalse(isTransientResumeFailure(HelmError("POST /api/rpc → 404")))
        assertFalse(isTransientResumeFailure(HelmError("That live Codex terminal has closed or changed owner.")))
        assertTrue(RESUME_ATTEMPTS in 2..6)
    }
}
