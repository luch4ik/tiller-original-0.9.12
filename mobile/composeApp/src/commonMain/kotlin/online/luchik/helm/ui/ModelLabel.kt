package online.luchik.helm.ui

/** Display only: keep routing IDs unchanged. */
internal fun modelLabel(value: String): String = value
    .replace(Regex("(?:tiller-proxy::)?(?:bedrock/)?(?:us[.])?openai[.]gpt-6-astra"), "GPT-6 Astra")
    .replace(Regex("(?:tiller-proxy::)?(?:bedrock/)?(?:us[.])?anthropic[.]claude-(opus|sonnet)-([0-9.]+)")) {
        "${it.groupValues[1].replaceFirstChar(Char::uppercase)} ${it.groupValues[2]}"
    }
