package online.luchik.helm

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Local service-managed encryption, not protection against the logged-in OS user. */
internal object ContextVault {
    private fun privateFile(file: File, bytes: ByteArray) {
        if(!file.exists()) Files.createFile(file.toPath(), PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
        Files.setPosixFilePermissions(file.toPath(), PosixFilePermissions.fromString("rw-------"))
        Files.write(file.toPath(), bytes)
    }
    private fun key(dir: File): SecretKeySpec {
        dir.mkdirs()
        val file=File(dir,"context.key")
        if(!file.exists()) {
            check(!File(dir,"context.enc").exists()) { "Context encryption key missing" }
            privateFile(file, ByteArray(32).also { SecureRandom().nextBytes(it) })
        }
        return SecretKeySpec(file.readBytes().also { require(it.size==32) }, "AES")
    }
    fun read(dir: File): String? {
        val file=File(dir,"context.enc"); if(!file.exists()) return null
        val bytes=file.readBytes(); require(bytes.size>=28)
        val cipher=Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE,key(dir),GCMParameterSpec(128,bytes.copyOfRange(0,12)))
        return cipher.doFinal(bytes.copyOfRange(12,bytes.size)).decodeToString()
    }
    fun write(dir: File, value: String) {
        if(value.isEmpty()) { Files.deleteIfExists(File(dir,"context.enc").toPath()); return }
        val cipher=Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE,key(dir))
        val tmp=File(dir,"context.enc.tmp")
        privateFile(tmp,cipher.iv+cipher.doFinal(value.encodeToByteArray()))
        Files.move(tmp.toPath(),File(dir,"context.enc").toPath(),StandardCopyOption.REPLACE_EXISTING,StandardCopyOption.ATOMIC_MOVE)
    }
}
