package dev.drycommit.core

const val DRYCOMMIT_PROTOCOL = "drycommit/v1"
const val EXECUTION_PHASE_REHEARSAL = "REHEARSAL_ONLY_NOT_COMMITTED"
const val ABSENT_FINGERPRINT = "absent"

enum class PolicyVerdict {
    SELF_COMMITTABLE,
    NEEDS_HUMAN_COUNTERSIGN,
    HARD_BLOCKED,
}

enum class BlastSeverity {
    LOW,
    MEDIUM,
    HIGH,
    CRITICAL,
}

enum class ChangeType {
    CREATE,
    MODIFY,
    DELETE,
    CHMOD,
    EXTERNAL,
}

enum class DryCommitErrorCode {
    DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED,
    DC_ERR_TOKEN_ALREADY_CONSUMED,
    DC_ERR_STATE_DRIFT_CONFLICT,
    DC_ERR_HUMAN_REJECTED,
    DC_ERR_THRASHING_CIRCUIT_OPEN,
}

class DryCommitException(
    val code: DryCommitErrorCode,
    message: String,
    val details: Map<String, Any?> = emptyMap(),
    cause: Throwable? = null,
) : RuntimeException("[$code] $message", cause)

data class PreStateEntry(
    val target: String,
    val fingerprint: String,
)

data class FileDiffPreview(
    val target: String,
    val changeType: ChangeType,
    val preStateFingerprint: String,
    val preview: String,
) {
    fun toMap(): Map<String, Any?> = linkedMapOf(
        "target" to target,
        "changeType" to changeType.name,
        "preStateFingerprint" to preStateFingerprint,
        "preview" to preview,
    )
}

data class BlastRadiusMetrics(
    val filesCreated: Int = 0,
    val filesModified: Int = 0,
    val filesDeleted: Int = 0,
    val trackedDirtyFilesTouched: Int = 0,
    val linesAdded: Int = 0,
    val linesRemoved: Int = 0,
    val droppedExports: List<String>? = null,
    val shrinkagePercent: Double? = null,
) {
    fun toMap(): Map<String, Any?> {
        val map = linkedMapOf<String, Any?>(
            "filesCreated" to filesCreated,
            "filesModified" to filesModified,
            "filesDeleted" to filesDeleted,
            "trackedDirtyFilesTouched" to trackedDirtyFilesTouched,
            "linesAdded" to linesAdded,
            "linesRemoved" to linesRemoved,
        )
        if (!droppedExports.isNullOrEmpty()) {
            map["droppedExports"] = droppedExports
        }
        if (shrinkagePercent != null) {
            map["shrinkagePercent"] = shrinkagePercent
        }
        return map
    }
}

data class BlastRadius(
    val severity: BlastSeverity,
    val summary: String,
    val metrics: BlastRadiusMetrics,
    val warnings: List<String> = emptyList(),
) {
    fun toMap(): Map<String, Any?> = linkedMapOf(
        "severity" to severity.name,
        "summary" to summary,
        "metrics" to metrics.toMap(),
        "warnings" to warnings,
    )
}

data class RehearsalReceipt(
    val protocol: String = DRYCOMMIT_PROTOCOL,
    val executionPhase: String = EXECUTION_PHASE_REHEARSAL,
    val toolName: String,
    val planToken: String?,
    val expiresAtEpochMs: Long?,
    val policyVerdict: PolicyVerdict,
    val errorCode: DryCommitErrorCode? = null,
    val blastRadius: BlastRadius,
    val diffs: List<FileDiffPreview>,
    val agentGuidance: String = if (policyVerdict == PolicyVerdict.HARD_BLOCKED) {
        HARD_BLOCKED_GUIDANCE
    } else {
        DEFAULT_AGENT_GUIDANCE
    },
) {
    fun toMap(): Map<String, Any?> {
        val map = linkedMapOf<String, Any?>(
            "protocol" to protocol,
            "executionPhase" to executionPhase,
            "toolName" to toolName,
            "planToken" to planToken,
            "expiresAtEpochMs" to expiresAtEpochMs,
            "policyVerdict" to policyVerdict.name,
        )
        if (errorCode != null) {
            map["errorCode"] = errorCode.name
        }
        map["blastRadius"] = blastRadius.toMap()
        map["diffs"] = diffs.map { it.toMap() }
        map["agentGuidance"] = agentGuidance
        return map
    }

    fun toJson(): String = CanonicalJson.stringify(toMap())

    companion object {
        const val DEFAULT_AGENT_GUIDANCE =
            "Action NOT committed yet. Review warnings carefully: if unintended files or entities were matched, call the original tool again with narrower arguments. If the blast radius matches user intent, call commit_staged_plan(planToken, justification)."

        const val HARD_BLOCKED_GUIDANCE =
            "Action HARD_BLOCKED by DryCommit safety policy and NOT staged. Do not retry the same destructive pattern; choose a safer, narrower approach or ask the user for clarification."

        @JvmStatic
        fun fromJson(json: String): RehearsalReceipt {
            val map = CanonicalJson.parseObject(json)
            val brMap = requireObject(map["blastRadius"], "blastRadius")
            val mMap = requireObject(brMap["metrics"], "blastRadius.metrics")
            @Suppress("UNCHECKED_CAST")
            val warnings = (brMap["warnings"] as? List<Any?>)?.map { it.toString() } ?: emptyList()
            @Suppress("UNCHECKED_CAST")
            val dropped = (mMap["droppedExports"] as? List<Any?>)?.map { it.toString() }
            val shrinkage = (mMap["shrinkagePercent"] as? Number)?.toDouble()

            @Suppress("UNCHECKED_CAST")
            val diffItems = (map["diffs"] as? List<Any?>).orEmpty().map { item ->
                val d = requireObject(item, "diffs[]")
                FileDiffPreview(
                    target = d["target"].toString(),
                    changeType = ChangeType.valueOf(d["changeType"].toString()),
                    preStateFingerprint = d["preStateFingerprint"].toString(),
                    preview = d["preview"].toString(),
                )
            }

            return RehearsalReceipt(
                protocol = map["protocol"]?.toString() ?: DRYCOMMIT_PROTOCOL,
                executionPhase = map["executionPhase"]?.toString() ?: EXECUTION_PHASE_REHEARSAL,
                toolName = requireString(map["toolName"], "toolName"),
                planToken = map["planToken"]?.toString(),
                expiresAtEpochMs = (map["expiresAtEpochMs"] as? Number)?.toLong(),
                policyVerdict = PolicyVerdict.valueOf(requireString(map["policyVerdict"], "policyVerdict")),
                errorCode = map["errorCode"]?.toString()?.let { DryCommitErrorCode.valueOf(it) },
                blastRadius = BlastRadius(
                    severity = BlastSeverity.valueOf(requireString(brMap["severity"], "severity")),
                    summary = requireString(brMap["summary"], "summary"),
                    metrics = BlastRadiusMetrics(
                        filesCreated = (mMap["filesCreated"] as? Number)?.toInt() ?: 0,
                        filesModified = (mMap["filesModified"] as? Number)?.toInt() ?: 0,
                        filesDeleted = (mMap["filesDeleted"] as? Number)?.toInt() ?: 0,
                        trackedDirtyFilesTouched = (mMap["trackedDirtyFilesTouched"] as? Number)?.toInt() ?: 0,
                        linesAdded = (mMap["linesAdded"] as? Number)?.toInt() ?: 0,
                        linesRemoved = (mMap["linesRemoved"] as? Number)?.toInt() ?: 0,
                        droppedExports = dropped,
                        shrinkagePercent = shrinkage,
                    ),
                    warnings = warnings,
                ),
                diffs = diffItems,
                agentGuidance = map["agentGuidance"]?.toString() ?: DEFAULT_AGENT_GUIDANCE,
            )
        }
    }
}

data class CommitStagedPlanInput(
    val planToken: String,
    val justification: String,
) {
    companion object {
        @JvmStatic
        fun fromJson(json: String): CommitStagedPlanInput {
            val map = CanonicalJson.parseObject(json)
            val allowed = setOf("planToken", "justification")
            val unexpected = map.keys.filter { it !in allowed }
            if (unexpected.isNotEmpty()) {
                throw IllegalArgumentException(
                    "commit_staged_plan accepts only planToken and justification; unexpected fields: $unexpected",
                )
            }
            return CommitStagedPlanInput(
                planToken = requireString(map["planToken"], "planToken"),
                justification = requireString(map["justification"], "justification"),
            )
        }
    }
}

data class CommitReceipt(
    val protocol: String = DRYCOMMIT_PROTOCOL,
    val planToken: String,
    val toolName: String,
    val status: String = "COMMITTED",
    val summary: String,
    val output: String,
) {
    fun toMap(): Map<String, Any?> = linkedMapOf(
        "protocol" to protocol,
        "planToken" to planToken,
        "toolName" to toolName,
        "status" to status,
        "summary" to summary,
        "output" to output,
    )

    fun toJson(): String = CanonicalJson.stringify(toMap())
}

@Suppress("UNCHECKED_CAST")
private fun requireObject(value: Any?, field: String): Map<String, Any?> {
    if (value is Map<*, *>) {
        return value as Map<String, Any?>
    }
    throw IllegalArgumentException("Expected JSON object for field '$field'")
}

private fun requireString(value: Any?, field: String): String {
    if (value is String && value.isNotEmpty()) {
        return value
    }
    throw IllegalArgumentException("Expected non-empty string for field '$field'")
}
