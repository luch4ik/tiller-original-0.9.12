package online.luchik.helm.state

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SessionTimestampTest {
    @Test fun fractionalGatewayTimesStayInToday() {
        val row = Json.parseToJsonElement("""{"updatedAt":1789821089.1915615}""").jsonObject
        assertEquals(1789821089L, row.unixSeconds("updatedAt"))
        assertEquals("now", ago(row.unixSeconds("updatedAt")!!, 1789821089000L))
        assertNull(row.long("updatedAt")) // Strict ID parsing is unchanged.
    }
    @Test fun integerAndInvalidTimes() {
        val row = Json.parseToJsonElement("""{"integer":1789821089,"negative":-1,"bad":"bad","huge":1e99}""").jsonObject
        assertEquals(1789821089L, row.unixSeconds("integer"))
        for (key in listOf("negative", "bad", "huge", "missing")) assertNull(row.unixSeconds(key))
    }
}
