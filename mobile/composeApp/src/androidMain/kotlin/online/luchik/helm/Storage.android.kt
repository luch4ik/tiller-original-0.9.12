package online.luchik.helm

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal object AppContext {
    lateinit var app: Context

    /** Receivers and workers can run before any Activity has set `app`. */
    fun ensure(ctx: Context) {
        if (!::app.isInitialized) app = ctx.applicationContext
    }
}

actual object Storage {
    actual fun get(key: String): String? = migratedHelmUrl(key,
        pending[key]?.takeIf(String::isNotEmpty) ?: if (pending.containsKey(key)) null else SecureStorage.get(AppContext.app, key)) { put(key, it) }
    private val pending = java.util.concurrent.ConcurrentHashMap<String, String>()
    private val writer = java.util.concurrent.Executors.newSingleThreadExecutor { task ->
        Thread(task, "tiller-draft-storage").apply { isDaemon = true }
    }
    actual fun put(key: String, value: String) {
        if (key == "draft.v1" || key == "sendRetry.v1") {
            // Ordered writes preserve clear-after-send; reads immediately see the newest draft.
            // Keep the small in-memory value for this process so a read never waits for Keystore.
            pending[key] = value
            writer.execute { runCatching { SecureStorage.put(AppContext.app, key, value) } }
        } else SecureStorage.put(AppContext.app, key, value)
    }
}

/** All credential consumers, including receivers started without an Activity,
 * use this path. Only ciphertext enters preferences; the AES key never leaves
 * Android Keystore. Legacy plaintext migrates atomically before being read. */
internal object SecureStorage {
    private const val ALIAS = "online.luchik.helm.session.v1"

    /** Keys that only ever reach preferences as ciphertext: the credential (and
     *  the one its pairing began with), the half-written draft and the
     *  send-retry marker (message-derived). */
    private val SECURED = setOf("token", "pairing.v1", "draft.v1", "sendRetry.v1", "context.outbox.v1", "context.grant.v1", "automation.events.v1", "actions.key.v1", "actions.shortcut.v1")

    /** "token" → "secure.token.v1": the slot existing installs already hold. */
    private fun slotOf(name: String) = "secure.$name.v1"

    @Synchronized
    fun get(context: Context, name: String): String? {
        val prefs = context.getSharedPreferences("tiller", Context.MODE_PRIVATE)
        if (name !in SECURED) return prefs.getString(name, null)?.takeIf(String::isNotEmpty)
        prefs.getString(name, null)?.let { legacy ->
            put(context, name, legacy)
        }
        val encoded = prefs.getString(slotOf(name), null) ?: return null
        // Do not erase a saved pairing on a transient Keystore failure.
        return runCatching {
            val parts = encoded.split(':', limit = 2)
            require(parts.size == 2)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)))
            cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)).toString(Charsets.UTF_8)
        }.getOrNull()?.takeIf(String::isNotEmpty)
    }

    @Synchronized
    fun put(context: Context, name: String, value: String) {
        val edit = context.getSharedPreferences("tiller", Context.MODE_PRIVATE).edit()
        if (name !in SECURED) {
            edit.putString(name, value).apply()
            return
        }
        val slot = slotOf(name)
        if (value.isEmpty()) edit.remove(slot)
        else {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key())
            val iv = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
            val encrypted = Base64.encodeToString(cipher.doFinal(value.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
            edit.putString(slot, "$iv:$encrypted")
        }
        // Any legacy plaintext under the bare name goes in the same write.
        edit.remove(name)
        // The credential is the one write whose loss strands the pairing, so
        // it commits; the draft and retry marker are best-effort and must not
        // block the main thread on disk.
        if (name == "token" || name == "pairing.v1" || name.startsWith("context.") || name == "automation.events.v1" || name.startsWith("actions.")) check(edit.commit()) { "Could not persist encrypted state" }
        else edit.apply()
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true).build())
            generateKey()
        }
    }
}
