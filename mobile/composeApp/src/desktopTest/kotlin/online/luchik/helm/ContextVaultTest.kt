package online.luchik.helm

import kotlin.test.*
import java.nio.file.Files
import java.io.File

class ContextVaultTest {
    @Test fun encryptedRoundTripTamperAndDelete() {
        val dir=Files.createTempDirectory("tiller-context-test").toFile()
        try {
            assertNull(ContextVault.read(dir))
            ContextVault.write(dir,"private observation")
            assertEquals("private observation",ContextVault.read(dir))
            val file=File(dir,"context.enc")
            assertFalse(file.readBytes().decodeToString().contains("private observation"))
            val bytes=file.readBytes();bytes[bytes.lastIndex]=(bytes.last().toInt() xor 1).toByte();file.writeBytes(bytes)
            assertFails { ContextVault.read(dir) }
            ContextVault.write(dir,"")
            assertNull(ContextVault.read(dir))
        } finally { dir.deleteRecursively() }
    }
    @Test fun missingKeyDoesNotReplaceExistingCiphertext() {
        val dir=Files.createTempDirectory("tiller-context-key-test").toFile()
        try {
            ContextVault.write(dir,"private observation")
            File(dir,"context.key").delete()
            assertFails { ContextVault.read(dir) }
            assertFalse(File(dir,"context.key").exists())
        } finally { dir.deleteRecursively() }
    }
}
