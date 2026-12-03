package online.luchik.helm.state

import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlin.test.*

/**
 * Two hosts (the phone activity and the Android Auto display) each run a session. Each one must
 * stream only while its own surface is up: the car host used to flip the shared foreground flag
 * on and never off, so a backgrounded phone session kept its stream and terminal poll alive.
 */
class HostVisibilityTest {
    @Test fun aSessionStreamsOnlyWhileItsOwnSurfaceIsVisible() = runBlocking {
        val streams = AtomicInteger()
        LoopbackHelm { path, _, _ ->
            if (path == "/api/events") streams.incrementAndGet()
            200 to """{"result":{}}"""
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val car = MutableStateFlow(false)
            val session = HelmSession(helm.client, scope, car)
            try {
                session.start()
                delay(600)
                assertEquals(0, streams.get(), "a hidden surface never opens the event stream")
                assertTrue(session.paused, "and reports itself paused")

                car.value = true
                withTimeout(5_000) { while (streams.get() == 0) delay(20) }
                assertFalse(session.paused)

                car.value = false
                withTimeout(5_000) { while (!session.paused) delay(20) }
                delay(300)
                val settled = streams.get()
                delay(1_200)
                assertEquals(settled, streams.get(), "no reconnects once the surface is gone")
            } finally { session.close(); scope.cancel() }
        }
    }

    @Test fun twoHostsKeepIndependentStreams() = runBlocking {
        val streams = AtomicInteger()
        LoopbackHelm { path, _, _ ->
            if (path == "/api/events") streams.incrementAndGet()
            200 to """{"result":{}}"""
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val phone = MutableStateFlow(false)
            val car = MutableStateFlow(true)
            val phoneSession = HelmSession(helm.client, scope, phone)
            val carSession = HelmSession(helm.client, scope, car)
            try {
                phoneSession.start(); carSession.start()
                withTimeout(5_000) { while (carSession.paused || streams.get() == 0) delay(20) }
                assertTrue(phoneSession.paused, "the pocketed phone stays quiet while the car shows Tiller")
                phone.value = true
                withTimeout(5_000) { while (phoneSession.paused) delay(20) }
                car.value = false
                withTimeout(5_000) { while (!carSession.paused) delay(20) }
                assertFalse(phoneSession.paused, "the car leaving does not stop the phone")
            } finally { phoneSession.close(); carSession.close(); scope.cancel() }
        }
    }
}
