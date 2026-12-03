package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import online.luchik.helm.state.Approval

/** Codex server requests the dock must describe instead of "Approve an action · <method>". */
class ApprovalCopyTest {
    private fun approval(method: String, params: String) =
        Approval(1, method, Json.parseToJsonElement(params).jsonObject)

    @Test
    fun mcpToolCallElicitationNamesTheTool() {
        val copy = describeApproval(approval("mcpServer/elicitation/request",
            """{"threadId":"t","serverName":"docs","mode":"form","message":"Allow search?","requestedSchema":{"type":"object","properties":{}},"_meta":{"codex_approval_kind":"mcp_tool_call","tool_title":"search"}}"""))
        assertEquals("Allow a tool call" to "Allow search?\ndocs · search", copy)
    }

    @Test
    fun urlElicitationShowsTheLink() {
        val copy = describeApproval(approval("mcpServer/elicitation/request",
            """{"threadId":"t","serverName":"x","mode":"url","url":"https://example.test/login","elicitationId":"e","message":"Sign in"}"""))
        assertEquals("Open a sign-in page" to "Sign in\nx\nhttps://example.test/login", copy)
    }

    @Test
    fun networkApprovalNamesTheHost() {
        val copy = describeApproval(approval("item/commandExecution/requestApproval",
            """{"threadId":"t","turnId":"u","itemId":"i","networkApprovalContext":{"host":"pypi.org","protocol":"https"}}"""))
        assertEquals("Allow network access" to "https pypi.org", copy)
    }

    @Test
    fun permissionsListWhatIsAsked() {
        val copy = describeApproval(approval("item/permissions/requestApproval",
            """{"threadId":"t","turnId":"u","itemId":"i","cwd":"/w","reason":"needs the cache","permissions":{"network":{"enabled":true},"fileSystem":{"write":["/w/cache"]}}}"""))
        assertEquals("Grant a permission" to "needs the cache\nnetwork access\nwrite /w/cache", copy)
    }
}
