package online.luchik.helm

import kotlin.test.*
import online.luchik.helm.state.DeepLink

class AssistantTest {
    @Test fun languageDetectionAndExplicitChoice() {
        assertEquals("he", speechLanguage("שלום"))
        assertEquals("ru", speechLanguage("Привет"))
        assertEquals("ar", speechLanguage("مرحبا"))
        assertEquals("en", speechLanguage("Hello"))
        assertEquals("fr", speechLanguage("Bonjour", "fr"))
    }
    @Test fun endpointNeedsSpeechAndPause() {
        val endpoint = SpeechEndpoint()
        repeat(30) { assertFalse(endpoint.sample(0f)) }
        assertFalse(endpoint.heardSpeech)
        repeat(4) { assertFalse(endpoint.sample(0.1f)) }
        repeat(11) { assertFalse(endpoint.sample(0f)) }
        assertTrue(endpoint.sample(0f))
        assertTrue(endpoint.heardSpeech)
    }
    @Test fun emptyRecordingIsBounded() {
        val endpoint = SpeechEndpoint()
        repeat(299) { assertFalse(endpoint.sample(0f)) }
        assertTrue(endpoint.sample(0f))
        assertFalse(endpoint.heardSpeech)
    }
    @Test fun deepLinkCannotInjectTextOrStartMicrophone() {
        DeepLink.pendingAssistant.value = null
        DeepLink.assistantUrl("tiller://voice?token=ignored")
        assertNull(DeepLink.pendingAssistant.value)
        DeepLink.assistantUrl("tiller://music")
        assertEquals("music", DeepLink.pendingAssistant.value)
        DeepLink.pendingAssistant.value = null
    }

    @Test fun assistantDeviceAndGateLinksOnlySelectScreens() {
        for (surface in listOf("assistant", "home", "gate", "curtains", "ac", "voice")) {
            DeepLink.pendingAssistant.value = null
            DeepLink.assistantUrl("tiller://$surface")
            assertEquals(surface, DeepLink.pendingAssistant.value)
            DeepLink.pendingAssistant.value = null
            DeepLink.assistantUrl("tiller://$surface?open=true")
            assertNull(DeepLink.pendingAssistant.value)
        }
    }
}
