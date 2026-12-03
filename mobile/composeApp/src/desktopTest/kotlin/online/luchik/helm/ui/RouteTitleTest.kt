package online.luchik.helm.ui

import online.luchik.helm.state.ModelChoice
import kotlin.test.Test
import kotlin.test.assertEquals

class RouteTitleTest {
    @Test
    fun claudeRouteKeepsTheConfiguredFamilyVisible() {
        assertEquals(
            "Claude · Opus 5",
            routeTitle(ModelChoice("claude-code", "claude-opus-5", "claude")),
        )
        assertEquals(
            "Claude · Sonnet 5",
            routeTitle(ModelChoice("claude-code", "Claude · Sonnet 5", "claude")),
        )
    }

    @Test
    fun hermesRouteNormalizesTheDefaultModel() {
        assertEquals(
            "Hermes · GLM-5.3",
            routeTitle(ModelChoice("hermes-agent", "ZHIPU/GLM-5.3", "hermes")),
        )
    }
}
