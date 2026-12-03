package online.luchik.helm

/** Tiny key-value persistence for the helm URL + token. */
expect object Storage {
    fun get(key: String): String?
    fun put(key: String, value: String)
}
