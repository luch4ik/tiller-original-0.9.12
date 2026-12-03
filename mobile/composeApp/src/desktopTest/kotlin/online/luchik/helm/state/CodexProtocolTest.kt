package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** Codex app-server 0.163 protocol details the Compose client must read like the web one. */
class CodexProtocolTest {
    private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    @Test
    fun stringTagsArriveAsJsonPrimitives() {
        // ChatStore hands noticeFrom the raw `codexErrorInfo` element.
        val error = obj("""{"codexErrorInfo":"contextWindowExceeded"}""")
        assertEquals(NoticeKind.Context, noticeFrom("m", error["codexErrorInfo"]).kind)
        assertEquals(NoticeKind.RateLimit, noticeFrom("m", obj("""{"i":"rateLimitExceeded"}""")["i"]).kind)
        assertEquals(NoticeKind.Overloaded, noticeFrom("m", obj("""{"i":"flexUnavailable"}""")["i"]).kind)
        assertEquals(NoticeKind.Error, noticeFrom("m", obj("""{"i":null}""")["i"]).kind)
    }

    @Test
    fun transportFailuresReadTheHttpStatus() {
        // Seen live on codex 0.163.0: a rejected API key is httpConnectionFailed + 401.
        assertEquals(NoticeKind.Auth, noticeFrom("m", obj("""{"httpConnectionFailed":{"httpStatusCode":401}}""")).kind)
        assertEquals(NoticeKind.RateLimit, noticeFrom("m", obj("""{"responseStreamConnectionFailed":{"httpStatusCode":429}}""")).kind)
        assertEquals(NoticeKind.Overloaded, noticeFrom("m", obj("""{"responseTooManyFailedAttempts":{"httpStatusCode":503}}""")).kind)
        assertEquals(NoticeKind.Error, noticeFrom("m", obj("""{"responseStreamDisconnected":{"httpStatusCode":null}}""")).kind)
        assertEquals(NoticeKind.NotSteerable, noticeFrom("m", obj("""{"activeTurnNotSteerable":{"turnKind":"review"}}""")).kind)
    }

    @Test
    fun asyncQuestionsRenderAsAList() {
        val raw = obj("""{"type":"agentMessage","questions":[{"title":"Ship it?","options":["yes","no"]},{"title":"Notes","options":null},{"title":" "}]}""")
        assertEquals("- Ship it? — yes · no\n- Notes", asyncQuestionsMarkdown(raw))
        assertEquals("", asyncQuestionsMarkdown(obj("""{"type":"agentMessage","questions":null}""")))
        assertEquals("", asyncQuestionsMarkdown(null))
    }
}
