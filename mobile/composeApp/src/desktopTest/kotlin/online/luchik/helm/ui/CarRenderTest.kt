package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.put
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.HomeDevice
import online.luchik.helm.state.HomeSnapshot
import org.jetbrains.skia.EncodedImageFormat
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * Renders the Android Auto surfaces headless, at car display sizes and densities, so the car home
 * can be eyeballed without a head unit (DHU gets no video from AA 18.1). PNGs land in
 * artifacts/l1128-aa/car/. The car activity itself can't run off a head unit; this renders the same
 * Compose the car host shows, under SheetHost.Car. Not a pixel assertion — it only fails if the
 * surface came back blank.
 */
class CarRenderTest {
    private val outDir = File(System.getProperty("tiller.artifacts") ?: "/home/example/tiller-l1128-aa/artifacts/l1128-aa/car").apply { mkdirs() }

    /** Two real head-unit geometries: the emulator's 800x480 @1x and a common 1080p HU at ~1.5x. */
    private val sizes = listOf(
        Triple("hu-800x480@1x", Triple(800, 480, 1.0f), false),
        Triple("hu-1080p@1.5x", Triple(1920, 1080, 1.5f), false),
    )

    private fun session(scope: CoroutineScope): Pair<HelmSession, AutoCloseable> {
        // A loopback helm that answers the house with a few devices so "Lights" shows a live count.
        val devices = listOf(
            HomeDevice("bf71", "Main light", online = true, power = "on",
                status = kotlinx.serialization.json.buildJsonObject {
                    put("switch_1", kotlinx.serialization.json.JsonPrimitive(true))
                    put("switch_2", kotlinx.serialization.json.JsonPrimitive(false))
                },
                category = "kg"),
        )
        val snapshot = HomeSnapshot(devices, observedAt = online.luchik.helm.state.nowMs(), stale = false)
        val helm = online.luchik.helm.state.LoopbackHelm { path, _, _ ->
            when {
                // HelmClient.tuyaSnapshot reads /api/tuya/devices?fresh=1 (the path arrives without the query).
                path == "/api/tuya/devices" -> 200 to snapshotJson(snapshot)
                else -> 200 to """{"result":{}}"""
            }
        }
        val s = HelmSession(helm.client, scope)
        return s to helm
    }

    private fun snapshotJson(s: HomeSnapshot): String {
        val rows = s.devices.joinToString(",") { d ->
            """{"id":"${d.id}","name":"${d.name}","online":${d.online},"power":${d.power?.let { "\"$it\"" }},"status":${d.status},"category":${d.category?.let { "\"$it\"" }}}"""
        }
        return """{"devices":[$rows],"observedAt":${s.observedAt},"stale":false}"""
    }

    private fun render(name: String, w: Int, h: Int, density: Float, body: @Composable () -> Unit) {
        val scene = ImageComposeScene(width = w, height = h, density = Density(density)) {
            CompositionLocalProvider(LocalSheetHost provides SheetHost.Car) {
                // Same as the car host: TillerApp runs under CarScale there.
                CarScale {
                    TillerTheme {
                        Box(Modifier.fillMaxSize().background(Palette.Canvas)) { body() }
                    }
                }
            }
        }
        try {
            val bytes = scene.render().encodeToData(EncodedImageFormat.PNG)!!.bytes
            val file = File(outDir, "$name.png")
            file.writeBytes(bytes)
            // A solid-colour (blank) PNG compresses to a few hundred bytes; real content is many KB.
            assertTrue(bytes.size > 3000, "$name rendered near-blank (${bytes.size} bytes)")
            println("car screenshot $name -> ${file.absolutePath} (${bytes.size} bytes)")
        } finally {
            scene.close()
        }
    }

    @Test fun carHomeAndSheetsRenderAtCarSizes() {
        val scope = CoroutineScope(SupervisorJob())
        val (s, helm) = session(scope)
        try {
            // A rendered frame is taken at once, so read the house first: "Lights" shows its live count.
            kotlinx.coroutines.runBlocking { s.home.open() }
            assertTrue(s.home.devices?.isNotEmpty() == true, "the loopback house did not load")
            for ((name, geom, _) in sizes) {
                val (w, h, d) = geom
                render("home-$name", w, h, d) {
                    // The car home is reached through the empty-chat hero; render that surface.
                    Box(Modifier.fillMaxSize().padding(top = 8.dp)) { CarQuickActions(s) {} }
                }
                render("gate-confirm-$name", w, h, d) {
                    AssistantGateControls(s) {}
                }
            }
        } finally {
            s.close(); (helm as AutoCloseable).close(); scope.cancel()
        }
    }
}
