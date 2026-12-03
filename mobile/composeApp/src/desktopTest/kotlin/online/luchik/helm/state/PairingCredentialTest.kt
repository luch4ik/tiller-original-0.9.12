package online.luchik.helm.state

import java.util.Collections
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.HelmError
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PairingCredentialTest {
    @Test
    fun validSessionIsVerifiedWithoutConsumingAnotherEnrollment() = runBlocking<Unit> {
        val requests = Collections.synchronizedList(mutableListOf<Pair<String, JsonObject?>>())
        val credential = "ts1.test-session"
        LoopbackHelm { path, _, params ->
            requests += path to params
            200 to """{"authenticated":true}"""
        }.use { fixture ->
            val client = HelmClient(fixture.http, fixture.baseUrl, credential)
            assertEquals(credential, client.resolvePairingCredential())
            assertEquals(1, requests.size)
            assertEquals("/api/session", requests.single().first)
            assertNull(requests.single().second)
        }
    }

    @Test
    fun rejectedSessionCannotBeReenrolledOrReturned() = runBlocking<Unit> {
        val requests = Collections.synchronizedList(mutableListOf<JsonObject?>())
        LoopbackHelm { _, _, params ->
            requests += params
            200 to """{"authenticated":false}"""
        }.use { fixture ->
            val client = HelmClient(fixture.http, fixture.baseUrl, "ts1.expired-session")
            val failure = assertFailsWith<HelmError> { client.resolvePairingCredential() }
            assertTrue(failure.message.orEmpty().contains("expired or revoked"))
            assertEquals(1, requests.size)
            assertNull(requests.single())
        }
    }

    @Test
    fun unavailableVerificationDoesNotAcceptASession() = runBlocking<Unit> {
        LoopbackHelm { _, _, _ ->
            503 to """{"error":"Temporarily unavailable"}"""
        }.use { fixture ->
            val client = HelmClient(fixture.http, fixture.baseUrl, "ts1.test-session")
            assertFailsWith<HelmError> { client.resolvePairingCredential() }
        }
    }

    @Test
    fun freshEnrollmentIsExchangedExactlyOnce() = runBlocking<Unit> {
        val requests = Collections.synchronizedList(mutableListOf<Pair<String, JsonObject?>>())
        LoopbackHelm { path, _, params ->
            requests += path to params
            200 to """{"sessionToken":"ts1.new-session"}"""
        }.use { fixture ->
            val client = HelmClient(fixture.http, fixture.baseUrl, "fresh-pairing-code")
            assertEquals("ts1.new-session", client.resolvePairingCredential())
            assertEquals(1, requests.size)
            assertEquals("/api/session", requests.single().first)
            assertEquals("fresh-pairing-code", requests.single().second?.get("token")?.jsonPrimitive?.content)
        }
    }

    @Test
    fun consumedEnrollmentStillFails() = runBlocking<Unit> {
        LoopbackHelm { _, _, _ ->
            401 to """{"error":"This onboarding token has already been used."}"""
        }.use { fixture ->
            val client = HelmClient(fixture.http, fixture.baseUrl, "used-pairing-code")
            assertFailsWith<HelmError> { client.resolvePairingCredential() }
        }
    }
}
