package online.luchik.helm.state

/**
 * Which kind of media a generation step is making — decides which veil plays
 * while it runs and how the finished artifact is revealed.
 */
enum class GenKind(val id: String) {
    Image("image"), Video("video"), Music("music"), Speech("speech"), Model("model");

    companion object {
        fun fromId(value: String?): GenKind? = when (value?.lowercase()?.trim()) {
            "image", "img", "picture" -> Image
            "video", "clip" -> Video
            "music", "song", "track" -> Music
            "speech", "tts", "voice", "audio" -> Speech
            "model", "3d", "mesh" -> Model
            else -> null
        }
    }
}

private val VIDEO = Regex("video|seedance|kling|veo|sora|runway|pika|luma|animate|movie|clip_gen|img2vid|txt2vid|text_to_video|image_to_video")
private val MUSIC = Regex("music|song|suno|udio|lyria|jingle|compose_track|melody|beat_gen|soundtrack")
private val SPEECH = Regex("(?<![a-z])tts(?![a-z])|speech|speak|voice_gen|voiceover|narrat|elevenlabs|text_to_speech|say_text|dub")
private val MODEL = Regex("(?<![a-z0-9])3d(?![a-z])|mesh|tripo|hyper3d|glb|gltf|model_gen|text_to_3d|image_to_3d|sculpt")
private val IMAGE = Regex("image|img|picture|photo|draw|paint|seedream|dall|gpt.?image|flux|imagen|midjourney|comfy|illustrat|txt2img|text_to_image|sketch|thumbnail|inpaint|upscale|render_image|banner|poster|logo")
private val ANALYSIS = Regex("vision|analy[sz]e|describe|caption|ocr|detect|classif|search|read|list|view|inspect|recogni|transcri|identify|find|get_|fetch|download|upload|browse")

/**
 * Classify a tool step by its name and arguments. Analysis tools that merely
 * look at media (vision_analyze, describe_image, music recognition) are not
 * generations and return null; so does anything unrecognised. Video wins
 * over image so `image_to_video` is a video; music over speech so a song
 * with lyrics is music; the arguments break ties for multi-purpose tools
 * (a ComfyUI workflow can make any of them).
 */
fun genKindOf(tool: String?, arguments: String? = null): GenKind? {
    val name = tool?.lowercase()?.trim().orEmpty()
    if (name.isEmpty()) return null
    if (ANALYSIS.containsMatchIn(name) && !Regex("generat|create|make|render|produce").containsMatchIn(name)) return null
    val args = arguments?.lowercase().orEmpty().take(600)
    val multi = Regex("comfy|generate_media|media_gen|create_media|make_media|generate$|^generate|fal_|replicate").containsMatchIn(name)
    fun byArgs(): GenKind? = when {
        args.isEmpty() -> null
        VIDEO.containsMatchIn(args) -> GenKind.Video
        MUSIC.containsMatchIn(args) -> GenKind.Music
        Regex("speech|tts|voice").containsMatchIn(args) -> GenKind.Speech
        MODEL.containsMatchIn(args) -> GenKind.Model
        Regex("image|picture|photo").containsMatchIn(args) -> GenKind.Image
        else -> null
    }
    return when {
        VIDEO.containsMatchIn(name) -> GenKind.Video
        MUSIC.containsMatchIn(name) -> GenKind.Music
        SPEECH.containsMatchIn(name) -> GenKind.Speech
        MODEL.containsMatchIn(name) -> GenKind.Model
        multi -> byArgs() ?: if (IMAGE.containsMatchIn(name)) GenKind.Image else if (Regex("generat|create|make").containsMatchIn(name)) GenKind.Image else null
        IMAGE.containsMatchIn(name) -> GenKind.Image
        else -> null
    }
}
