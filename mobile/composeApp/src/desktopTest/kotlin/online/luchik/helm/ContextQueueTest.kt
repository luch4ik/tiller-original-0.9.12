package online.luchik.helm

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import online.luchik.helm.net.HelmClient
import kotlin.test.*

/**
 * Run only with a disposable XDG_CONFIG_HOME; never touches an enrolled profile.
 * The desktop Storage actual persists to `$XDG_CONFIG_HOME/tiller-desktop/state.json`, and this test
 * writes a fixture token and grant there. The Gradle task pins XDG_CONFIG_HOME to `build/test-xdg`
 * (build.gradle.kts); an ad-hoc run may use `/tmp/tiller-context-<pid>`. Anything else — above all the
 * real `$HOME/.config` — skips (JUnit assumption) instead of failing the suite or touching a pairing.
 */
class ContextQueueTest {
    @Test fun failedUploadReplaysStableIdsAndRevocationPurges() = runBlocking {
        val xdg = System.getenv("XDG_CONFIG_HOME").orEmpty()
        val realConfig = java.io.File(System.getProperty("user.home").orEmpty(), ".config").absolutePath
        val disposable = xdg.isNotBlank() &&
            java.io.File(xdg).absolutePath != realConfig &&
            (xdg.contains("tiller-context") || xdg.contains("test-xdg"))
        org.junit.Assume.assumeTrue(
            "ContextQueueTest needs a disposable XDG_CONFIG_HOME (build/test-xdg or /tmp/tiller-context-*), got '$xdg'",
            disposable,
        )
        var grant=2;var enabled=true;var fail=true;var workspace="test";var statusRequests=0
        val batches=mutableListOf<JsonArray>()
        val server=HttpServer.create(InetSocketAddress("127.0.0.1",0),0)
        server.createContext("/api/context/status") { e ->
            statusRequests++
            val body=buildJsonObject {
                put("workspace",workspace);put("paused",false)
                put("consent",buildJsonObject { put("diagnostics",buildJsonObject {
                    put("sync",enabled);put("ai",false);put("version",grant);put("retentionDays",7)
                }) })
            }.toString().toByteArray()
            e.sendResponseHeaders(200,body.size.toLong());e.responseBody.use { it.write(body) }
        }
        server.createContext("/api/context/events") { e ->
            batches+=Json.parseToJsonElement(e.requestBody.readBytes().decodeToString()).jsonArray
            val body="{}".toByteArray();e.sendResponseHeaders(if(fail)503 else 200,body.size.toLong());e.responseBody.use { it.write(body) }
        }
        server.createContext("/api/realtime/models") { e ->
            val body="{}".toByteArray();e.sendResponseHeaders(200,body.size.toLong());e.responseBody.use { it.write(body) }
        }
        server.createContext("/api/fs/media") { e ->
            e.sendResponseHeaders(404,-1);e.close()
        }
        server.start();val http=HttpClient(OkHttp)
        val base="http://127.0.0.1:"+server.address.port
        try {
            Storage.put("token","fixture");online.luchik.helm.state.Pairing.begin("fixture");Storage.put("context.grant.v1",base+"|fixture")
            Storage.put("context.workspace.v1",workspace);Storage.put("context.background","false")
            Storage.put("context.enabled.diagnostics","true");Storage.put("context.outbox.v1","")
            val client=HelmClient(http,base,"fixture")
            PersonalContext.tick(client,background=true)
            assertEquals(0,statusRequests);assertTrue(batches.isEmpty())
            PersonalContext.tick(client)
            assertNotNull(PersonalContext.error);assertNotNull(Storage.get("context.outbox.v1"))
            val first=batches.first().first().jsonObject["id"]
            fail=false;PersonalContext.tick(client)
            assertEquals(first,batches.last().first().jsonObject["id"])
            assertNull(Storage.get("context.outbox.v1"));assertNull(PersonalContext.error)
            client.realtimeModels();client.fetchMediaResult("private-fixture-path")
            PersonalContext.tick(client)
            val telemetry=batches.last().filter { it.jsonObject["kind"]?.jsonPrimitive?.content=="client.request" }
            assertEquals(setOf("voice","media"),telemetry.map { it.jsonObject["values"]!!.jsonObject["operation"]!!.jsonPrimitive.content }.toSet())
            assertFalse(telemetry.toString().contains("private-fixture-path"))
            assertTrue(telemetry.any { it.jsonObject["values"]!!.jsonObject["status"]?.jsonPrimitive?.int==404 })
            fail=true;PersonalContext.tick(client);assertNotNull(Storage.get("context.outbox.v1"))
            enabled=false;grant++;val count=batches.size;PersonalContext.tick(client)
            assertEquals(count,batches.size);assertNull(Storage.get("context.outbox.v1"))
            enabled=true;grant++;Storage.put("context.enabled.diagnostics","true");PersonalContext.tick(client)
            assertNotNull(Storage.get("context.outbox.v1"))
            PersonalContext.setEnabled("diagnostics",false)
            val pending=Storage.get("context.outbox.v1")?.let { Json.parseToJsonElement(it).jsonObject["events"]!!.jsonArray.size } ?: 0
            assertEquals(0,pending)
            Storage.put("context.enabled.diagnostics","true");PersonalContext.tick(client)
            assertNotNull(Storage.get("context.outbox.v1"))
            Storage.put("context.background","true");Storage.put("context.background.location","true")
            workspace="other-workspace";val beforeWorkspaceChange=batches.size
            PersonalContext.tick(client)
            assertEquals(beforeWorkspaceChange,batches.size)
            assertEquals("false",Storage.get("context.enabled.diagnostics"))
            assertEquals("false",Storage.get("context.background"))
            assertEquals("false",Storage.get("context.background.location"))
            assertNull(Storage.get("context.outbox.v1"))
            Storage.put("context.background","true");Storage.put("context.background.location","true")
            // Consent is bound to the pairing, not the bearer (which renews daily): a new pairing revokes.
            online.luchik.helm.state.Pairing.begin("different-pairing");Storage.put("token","different-pairing");PersonalContext.tick(HelmClient(http,base,"different-pairing"))
            assertEquals("false",Storage.get("context.enabled.diagnostics"))
            assertEquals("false",Storage.get("context.background"))
            assertEquals("false",Storage.get("context.background.location"))
            assertNull(Storage.get("context.outbox.v1"))
        } finally { http.close();server.stop(0) }
    }
}
