package online.luchik.helm

/** Never reuse a voice chat across a workspace credential or model change. */
data class AssistantConversation(val base: String, val credential: String, val model: String, val thread: String) {
    override fun toString() = "AssistantConversation(credential=redacted)"
    fun matches(base: String, credential: String, model: String) =
        this.base == base && this.credential == credential && this.model == model && thread.startsWith("hermes-")
}
