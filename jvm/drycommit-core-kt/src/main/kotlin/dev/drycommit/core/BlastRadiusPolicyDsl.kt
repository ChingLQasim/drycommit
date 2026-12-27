package dev.drycommit.core

import java.time.Duration

@DslMarker
annotation class DryCommitPolicyDsl

class BlastRadiusPolicy(
    val ttl: Duration = Duration.ofMinutes(5),
    val maxRehearsalAttempts: Int = 3,
    val maxAutoDeletedEntities: Int = 0,
    val maxAutoModifiedEntities: Int = 10,
    val minCountersignSeverity: BlastSeverity = BlastSeverity.HIGH,
    private val hardBlockPredicates: List<(BlastRadius) -> String?> = emptyList(),
    private val countersignPredicates: List<(BlastRadius) -> Boolean> = emptyList(),
) {
    fun evaluate(blastRadius: BlastRadius, driverSuggested: PolicyVerdict? = null): PolicyVerdict {
        for (predicate in hardBlockPredicates) {
            if (predicate(blastRadius) != null) {
                return PolicyVerdict.HARD_BLOCKED
            }
        }
        if (driverSuggested == PolicyVerdict.HARD_BLOCKED) {
            return PolicyVerdict.HARD_BLOCKED
        }
        if (driverSuggested == PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN) {
            return PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN
        }
        if (blastRadius.severity.ordinal >= minCountersignSeverity.ordinal) {
            return PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN
        }
        if (blastRadius.metrics.filesDeleted > maxAutoDeletedEntities) {
            return PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN
        }
        if (blastRadius.metrics.filesModified > maxAutoModifiedEntities) {
            return PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN
        }
        if (blastRadius.metrics.trackedDirtyFilesTouched > 0) {
            return PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN
        }
        if (countersignPredicates.any { it(blastRadius) }) {
            return PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN
        }
        return PolicyVerdict.SELF_COMMITTABLE
    }
}

@DryCommitPolicyDsl
class BlastRadiusPolicyBuilder {
    var ttl: Duration = Duration.ofMinutes(5)
    var maxRehearsalAttempts: Int = 3
    var maxAutoDeletedEntities: Int = 0
    var maxAutoModifiedEntities: Int = 10
    var minCountersignSeverity: BlastSeverity = BlastSeverity.HIGH

    private val hardBlockPredicates = mutableListOf<(BlastRadius) -> String?>()
    private val countersignPredicates = mutableListOf<(BlastRadius) -> Boolean>()

    fun hardBlockWhen(predicate: (BlastRadius) -> String?) {
        hardBlockPredicates.add(predicate)
    }

    fun requireCountersignWhen(predicate: (BlastRadius) -> Boolean) {
        countersignPredicates.add(predicate)
    }

    fun build(): BlastRadiusPolicy = BlastRadiusPolicy(
        ttl = ttl,
        maxRehearsalAttempts = maxRehearsalAttempts,
        maxAutoDeletedEntities = maxAutoDeletedEntities,
        maxAutoModifiedEntities = maxAutoModifiedEntities,
        minCountersignSeverity = minCountersignSeverity,
        hardBlockPredicates = hardBlockPredicates.toList(),
        countersignPredicates = countersignPredicates.toList(),
    )
}

fun dryCommitPolicy(block: BlastRadiusPolicyBuilder.() -> Unit): BlastRadiusPolicy =
    BlastRadiusPolicyBuilder().apply(block).build()
