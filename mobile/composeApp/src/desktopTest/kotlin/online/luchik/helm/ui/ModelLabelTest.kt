package online.luchik.helm.ui
import kotlin.test.Test
import kotlin.test.assertEquals
class ModelLabelTest {
    @Test fun bedrockLabels() {
        assertEquals("GPT-6 Astra", modelLabel("tiller-proxy::bedrock/us.openai.gpt-6-astra"))
        assertEquals("Hermes · Opus 5", modelLabel("Hermes · us.anthropic.claude-opus-5"))
        assertEquals("GLM-5.3", modelLabel("GLM-5.3"))
    }
}
