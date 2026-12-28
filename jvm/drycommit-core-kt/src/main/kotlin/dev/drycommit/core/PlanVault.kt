package dev.drycommit.core

import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Clock
import java.time.Duration
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

enum class PlanRecordState {
    STAGED,
    COMMITTING,
    CONSUMED,
}

class SealedPlanRecord<TArtifact>(
    val planToken: String,
    val signature: String,
    val sessionId: String,
    val toolName: String,
    val lockedArgs: Map<String, Any?>,
    val preStateFingerprints: List<PreStateEntry>,
    val merkleRoot: String,
    val policyVerdict: PolicyVerdict,
    val blastRadius: BlastRadius,
    val diffs: List<FileDiffPreview>,
    val artifact: TArtifact,
    val createdAtEpochMs: Long,
    val expiresAtEpochMs: Long,
) {
    private val stateRef = AtomicReference(PlanRecordState.STAGED)

    val state: PlanRecordState
        get() = stateRef.get()

    internal fun compareAndSetState(expected: PlanRecordState, next: PlanRecordState): Boolean =
        stateRef.compareAndSet(expected, next)

    internal fun forceState(next: PlanRecordState) {
        stateRef.set(next)
    }
}

data class SealPlanRequest<TArtifact>(
    val sessionId: String,
    val toolName: String,
    val lockedArgs: Map<String, Any?>,
    val preStateFingerprints: List<PreStateEntry>,
    val policyVerdict: PolicyVerdict,
    val blastRadius: BlastRadius,
    val diffs: List<FileDiffPreview>,
    val artifact: TArtifact,
    val ttl: Duration? = null,
)

/**
 * Thread-safe, cryptographically bound vault holding rehearsed action records.
 * Enforces session binding, HMAC-SHA256 integrity, TTL expiry, LRU cap, and single-use consumption.
 */
class PlanVault<TArtifact>(
    secret: ByteArray = randomBytes(32),
    private val defaultTtl: Duration = Duration.ofMinutes(5),
    private val maxActivePerSession: Int = 32,
    private val clock: Clock = Clock.systemUTC(),
    private val onEvict: ((SealedPlanRecord<TArtifact>) -> Unit)? = null,
) : AutoCloseable {

    private val secretKey = secret.copyOf()
    private val records = ConcurrentHashMap<String, SealedPlanRecord<TArtifact>>()
    private val sessionTokens = ConcurrentHashMap<String, ArrayDeque<String>>()
    private val random = SecureRandom()

    fun seal(request: SealPlanRequest<TArtifact>): SealedPlanRecord<TArtifact> {
        require(request.policyVerdict != PolicyVerdict.HARD_BLOCKED) {
            "HARD_BLOCKED decisions must never be sealed in PlanVault."
        }
        val createdAt = clock.millis()
        val expiresAt = createdAt + (request.ttl ?: defaultTtl).toMillis()
        val merkleRoot = PreStateMerkle.computeRoot(request.preStateFingerprints)
        val signature = computeSignature(
            sessionId = request.sessionId,
            toolName = request.toolName,
            lockedArgs = request.lockedArgs,
            merkleRoot = merkleRoot,
            expiresAtEpochMs = expiresAt,
        )

        val nonceBytes = ByteArray(8)
        random.nextBytes(nonceBytes)
        val nonceHex = toHex(nonceBytes)
        val shortTag = signature.substring(0, 8)
        val planToken = "pln_${createdAt.toString(36)}_${nonceHex}_${shortTag}"

        val record = SealedPlanRecord(
            planToken = planToken,
            signature = signature,
            sessionId = request.sessionId,
            toolName = request.toolName,
            lockedArgs = request.lockedArgs.toMap(),
            preStateFingerprints = request.preStateFingerprints.toList(),
            merkleRoot = merkleRoot,
            policyVerdict = request.policyVerdict,
            blastRadius = request.blastRadius,
            diffs = request.diffs.toList(),
            artifact = request.artifact,
            createdAtEpochMs = createdAt,
            expiresAtEpochMs = expiresAt,
        )

        records[planToken] = record
        trackSessionToken(request.sessionId, planToken)
        return record
    }

    fun peek(planToken: String, sessionId: String): SealedPlanRecord<TArtifact> {
        val record = records[planToken]
            ?: throw DryCommitException(
                DryCommitErrorCode.DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED,
                "Plan token '$planToken' was not found or has expired. Re-run the original tool to rehearse again.",
            )

        if (record.sessionId != sessionId) {
            throw DryCommitException(
                DryCommitErrorCode.DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED,
                "Plan token '$planToken' is not valid for the current session.",
            )
        }

        if (clock.millis() > record.expiresAtEpochMs) {
            evictRecord(planToken)
            throw DryCommitException(
                DryCommitErrorCode.DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED,
                "Plan token '$planToken' has expired. Re-run the original tool to generate a fresh plan.",
            )
        }

        val expectedSig = computeSignature(
            sessionId = record.sessionId,
            toolName = record.toolName,
            lockedArgs = record.lockedArgs,
            merkleRoot = record.merkleRoot,
            expiresAtEpochMs = record.expiresAtEpochMs,
        )
        if (!constantTimeEqualsHex(record.signature, expectedSig)) {
            evictRecord(planToken)
            throw DryCommitException(
                DryCommitErrorCode.DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED,
                "Plan token '$planToken' failed cryptographic integrity verification.",
            )
        }

        if (record.state != PlanRecordState.STAGED) {
            throw DryCommitException(
                DryCommitErrorCode.DC_ERR_TOKEN_ALREADY_CONSUMED,
                "Plan token '$planToken' has already been consumed or is currently committing.",
            )
        }
        return record
    }

    fun beginCommit(planToken: String, sessionId: String): SealedPlanRecord<TArtifact> {
        val record = peek(planToken, sessionId)
        if (!record.compareAndSetState(PlanRecordState.STAGED, PlanRecordState.COMMITTING)) {
            throw DryCommitException(
                DryCommitErrorCode.DC_ERR_TOKEN_ALREADY_CONSUMED,
                "Plan token '$planToken' has already been consumed or is currently committing.",
            )
        }
        return record
    }

    fun completeCommit(planToken: String) {
        records[planToken]?.forceState(PlanRecordState.CONSUMED)
    }

    fun abortCommitToStaged(planToken: String) {
        records[planToken]?.compareAndSetState(PlanRecordState.COMMITTING, PlanRecordState.STAGED)
    }

    fun invalidate(planToken: String) {
        records[planToken]?.forceState(PlanRecordState.CONSUMED)
    }

    fun pruneExpired(): Int {
        val now = clock.millis()
        var removed = 0
        for ((token, record) in records.entries) {
            if (record.state == PlanRecordState.COMMITTING) {
                continue
            }
            if (now > record.expiresAtEpochMs) {
                evictRecord(token)
                removed++
            }
        }
        return removed
    }

    fun size(): Int = records.size

    override fun close() {
        for (token in records.keys.toList()) {
            evictRecord(token)
        }
        sessionTokens.clear()
    }

    internal fun computeSignature(
        sessionId: String,
        toolName: String,
        lockedArgs: Map<String, Any?>,
        merkleRoot: String,
        expiresAtEpochMs: Long,
    ): String {
        val payload = listOf(
            sessionId,
            toolName,
            CanonicalJson.stringify(lockedArgs),
            merkleRoot,
            expiresAtEpochMs.toString(),
        ).joinToString("|")
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secretKey, "HmacSHA256"))
        return toHex(mac.doFinal(payload.toByteArray(StandardCharsets.UTF_8)))
    }

    private fun constantTimeEqualsHex(a: String, b: String): Boolean {
        val ba = a.toByteArray(StandardCharsets.UTF_8)
        val bb = b.toByteArray(StandardCharsets.UTF_8)
        return ba.isNotEmpty() && MessageDigest.isEqual(ba, bb)
    }

    private fun trackSessionToken(sessionId: String, token: String) {
        val queue = sessionTokens.computeIfAbsent(sessionId) { ArrayDeque() }
        val toEvict = mutableListOf<String>()
        synchronized(queue) {
            queue.addLast(token)
            val excess = queue.size - maxActivePerSession
            if (excess > 0) {
                val iter = queue.iterator()
                var remaining = excess
                while (iter.hasNext() && remaining > 0) {
                    val candidate = iter.next()
                    val rec = records[candidate]
                    if (rec == null || rec.state != PlanRecordState.COMMITTING) {
                        iter.remove()
                        toEvict.add(candidate)
                        remaining--
                    }
                }
            }
        }
        for (old in toEvict) {
            evictRecord(old)
        }
    }

    private fun evictRecord(token: String) {
        val record = records.remove(token) ?: return
        val queue = sessionTokens[record.sessionId]
        if (queue != null) {
            synchronized(queue) {
                queue.remove(token)
                if (queue.isEmpty()) {
                    sessionTokens.remove(record.sessionId, queue)
                }
            }
        }
        if (record.state == PlanRecordState.CONSUMED) {
            return
        }
        try {
            onEvict?.invoke(record)
        } catch (_: Throwable) {
            // Cleanup callbacks must never break vault eviction.
        }
    }

    companion object {
        private val HEX_CHARS = "0123456789abcdef".toCharArray()

        private fun randomBytes(len: Int): ByteArray {
            val b = ByteArray(len)
            SecureRandom().nextBytes(b)
            return b
        }

        private fun toHex(bytes: ByteArray): String {
            val out = CharArray(bytes.size * 2)
            for (i in bytes.indices) {
                val v = bytes[i].toInt() and 0xFF
                out[i * 2] = HEX_CHARS[v ushr 4]
                out[i * 2 + 1] = HEX_CHARS[v and 0x0F]
            }
            return String(out)
        }
    }
}
