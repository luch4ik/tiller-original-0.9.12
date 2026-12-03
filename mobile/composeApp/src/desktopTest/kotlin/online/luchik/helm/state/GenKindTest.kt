package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class GenKindTest {
    @Test
    fun studioKindsResolve() {
        assertEquals(GenKind.Image, GenKind.fromId("image"))
        assertEquals(GenKind.Speech, GenKind.fromId("speech"))
        assertEquals(GenKind.Video, GenKind.fromId("video"))
        assertNull(GenKind.fromId("banana"))
    }

    @Test
    fun hermesToolNamesClassify() {
        assertEquals(GenKind.Image, genKindOf("generate_image"))
        assertEquals(GenKind.Image, genKindOf("image_gen"))
        assertEquals(GenKind.Image, genKindOf("seedream_txt2img"))
        assertEquals(GenKind.Video, genKindOf("video_generate"))
        assertEquals(GenKind.Video, genKindOf("image_to_video"), "video wins over image")
        assertEquals(GenKind.Video, genKindOf("kling_generate"))
        assertEquals(GenKind.Music, genKindOf("suno_generate_song"))
        assertEquals(GenKind.Music, genKindOf("music_generate"))
        assertEquals(GenKind.Speech, genKindOf("text_to_speech"))
        assertEquals(GenKind.Speech, genKindOf("elevenlabs_tts"))
        assertEquals(GenKind.Speech, genKindOf("tts"))
        assertEquals(GenKind.Model, genKindOf("meshy_text_to_3d"))
        assertEquals(GenKind.Model, genKindOf("hyper3d_generate"))
    }

    @Test
    fun lookingAtMediaIsNotGenerating() {
        assertNull(genKindOf("vision_analyze"))
        assertNull(genKindOf("describe_image"))
        assertNull(genKindOf("music_recognize"))
        assertNull(genKindOf("image_search"))
        assertNull(genKindOf("read_file"))
        assertNull(genKindOf("shell"))
        assertNull(genKindOf(null))
        assertNull(genKindOf(""))
    }

    @Test
    fun multiPurposeToolsReadTheirArguments() {
        assertEquals(GenKind.Video, genKindOf("comfyui", """{"workflow":"text-to-video","prompt":"a boat"}"""))
        assertEquals(GenKind.Music, genKindOf("comfyui", """{"workflow":"music","prompt":"a lullaby"}"""))
        assertEquals(GenKind.Image, genKindOf("comfyui", """{"workflow":"sdxl","prompt":"a boat"}"""))
        assertEquals(GenKind.Speech, genKindOf("fal_run", """{"model":"tts","text":"hello"}"""))
    }
}
