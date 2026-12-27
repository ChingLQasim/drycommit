package dev.drycommit.core

import java.nio.charset.StandardCharsets
import java.security.MessageDigest

/**
 * Deterministic SHA-256 and Merkle-root utilities matching `packages/core-ts/src/canonical-json.ts`.
 */
object PreStateMerkle {
    private val HEX_CHARS = "0123456789abcdef".toCharArray()

    @JvmStatic
    fun sha256Hex(content: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(content)
        val out = CharArray(digest.size * 2)
        for (i in digest.indices) {
            val v = digest[i].toInt() and 0xFF
            out[i * 2] = HEX_CHARS[v ushr 4]
            out[i * 2 + 1] = HEX_CHARS[v and 0x0F]
        }
        return String(out)
    }

    @JvmStatic
    fun sha256Hex(content: String): String =
        sha256Hex(content.toByteArray(StandardCharsets.UTF_8))

    @JvmStatic
    fun formatSha256Fingerprint(content: ByteArray): String =
        "sha256:${sha256Hex(content)}"

    @JvmStatic
    fun formatSha256Fingerprint(content: String): String =
        "sha256:${sha256Hex(content)}"

    @JvmStatic
    fun computeRoot(entries: List<PreStateEntry>): String {
        if (entries.isEmpty()) {
            return sha256Hex("EMPTY_PRE_STATE")
        }
        val sorted = entries.sortedWith { a, b -> a.target.compareTo(b.target) }
        var level = sorted.map { entry ->
            sha256Hex("leaf:${entry.target}\u0000${entry.fingerprint}")
        }
        while (level.size > 1) {
            val nextLevel = ArrayList<String>((level.size + 1) / 2)
            var i = 0
            while (i < level.size) {
                val left = level[i]
                val right = if (i + 1 < level.size) level[i + 1] else left
                nextLevel.add(sha256Hex("node:$left:$right"))
                i += 2
            }
            level = nextLevel
        }
        return level[0]
    }
}
