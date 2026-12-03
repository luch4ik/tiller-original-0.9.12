@file:OptIn(kotlinx.cinterop.ExperimentalForeignApi::class, kotlinx.cinterop.BetaInteropApi::class)

package online.luchik.helm

import kotlinx.cinterop.*
import platform.CoreFoundation.*
import platform.Foundation.CFBridgingRetain
import platform.Foundation.CFBridgingRelease
import platform.Foundation.NSData
import platform.Foundation.NSUserDefaults
import platform.Foundation.create
import platform.Security.*
import platform.posix.memcpy

actual object Storage {
    private val defaults = NSUserDefaults.standardUserDefaults

    actual fun get(key: String): String? {
        if (key !in setOf("token", "pairing.v1", "context.outbox.v1", "context.grant.v1")) return migratedHelmUrl(key, defaults.stringForKey(key)?.takeIf(String::isNotEmpty)) { put(key, it) }
        // Delete a legacy plaintext pairing only after its Keychain write succeeds.
        defaults.stringForKey(key)?.let { put(key, it) }
        return withQuery(query(key) + mapOf(kSecReturnData to kCFBooleanTrue, kSecMatchLimit to kSecMatchLimitOne)) { q ->
            memScoped {
                val result = alloc<CFTypeRefVar>()
                result.value = null
                val status = SecItemCopyMatching(q, result.ptr)
                if (status == errSecItemNotFound) return@memScoped null
                check(status == errSecSuccess) { "Could not read the saved session (Keychain $status)." }
                val data = CFBridgingRelease(result.value) as? NSData
                    ?: error("The saved session has an invalid Keychain value.")
                val bytes = ByteArray(data.length.toInt())
                if (bytes.isNotEmpty()) bytes.usePinned { memcpy(it.addressOf(0), data.bytes, data.length) }
                bytes.decodeToString().takeIf(String::isNotEmpty)
            }
        }
    }

    actual fun put(key: String, value: String) {
        if (key !in setOf("token", "pairing.v1", "context.outbox.v1", "context.grant.v1")) { defaults.setObject(value, forKey = key); return }
        if (value.isEmpty()) {
            val status = withQuery(query(key)) { SecItemDelete(it) }
            check(status == errSecSuccess || status == errSecItemNotFound) { "Could not remove the session (Keychain $status)." }
        } else {
            val bytes = value.encodeToByteArray()
            val data = bytes.usePinned { NSData.create(bytes = it.addressOf(0), length = bytes.size.toULong()) }
            val attributes = mapOf(kSecValueData to data, kSecAttrAccessible to kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
            val status = withQuery(query(key)) { q ->
                withQuery(attributes) { attrs -> SecItemUpdate(q, attrs) }
            }
            val written = if (status == errSecItemNotFound) withQuery(query(key) + attributes) { SecItemAdd(it, null) } else status
            check(written == errSecSuccess) { "Could not save the session (Keychain $written)." }
        }
        defaults.removeObjectForKey(key)
    }

    private fun query(account: String): Map<Any?, Any?> = mapOf(
        kSecClass to kSecClassGenericPassword,
        kSecAttrService to "online.luchik.helm.session",
        kSecAttrAccount to account,
    )

    private fun <T> withQuery(values: Map<*, *>, block: (CFDictionaryRef) -> T): T {
        // Security constants are CF pointers. Bridging a Kotlin Map boxes those
        // pointers instead of using the CFString keys, producing errSecParam (-50).
        val dictionary = CFDictionaryCreateMutable(
            kCFAllocatorDefault, 0,
            kCFTypeDictionaryKeyCallBacks.ptr, kCFTypeDictionaryValueCallBacks.ptr,
        ) ?: error("Could not prepare Keychain request.")
        try {
            values.forEach { (key, value) ->
                val cfKey = key as? CPointer<*> ?: error("Invalid Keychain query key.")
                if (value is CPointer<*>) {
                    CFDictionarySetValue(dictionary, cfKey, value)
                } else if (value is String) {
                    // Do not bridge Kotlin boxes into Security.framework queries.
                    val string = CFStringCreateWithCString(kCFAllocatorDefault, value, kCFStringEncodingUTF8)
                        ?: error("Invalid Keychain string.")
                    try { CFDictionarySetValue(dictionary, cfKey, string) }
                    finally { CFRelease(string) }
                } else {
                    val retained = CFBridgingRetain(value) ?: error("Invalid Keychain query value.")
                    try { CFDictionarySetValue(dictionary, cfKey, retained) }
                    finally { CFRelease(retained) }
                }
            }
            return block(dictionary)
        } finally { CFRelease(dictionary) }
    }
}
