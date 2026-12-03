package online.luchik.helm.ui

import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class BitmapCacheLockTest {
    @Test fun serializesConcurrentCacheAccess() {
        val pool = Executors.newFixedThreadPool(4)
        var count = 0
        try {
            val tasks = (1..8).map {
                Callable { repeat(1000) { withBitmapCacheLock { count++ } } }
            }
            pool.invokeAll(tasks, 10, TimeUnit.SECONDS).forEach { it.get() }
            assertEquals(8000, count)
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun releasesAfterExceptionAndAllowsReentry() {
        assertFailsWith<IllegalStateException> {
            withBitmapCacheLock { error("test") }
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            val result = pool.submit(Callable {
                withBitmapCacheLock { withBitmapCacheLock { 42 } }
            }).get(10, TimeUnit.SECONDS)
            assertEquals(42, result)
        } finally {
            pool.shutdownNow()
        }
    }
}
