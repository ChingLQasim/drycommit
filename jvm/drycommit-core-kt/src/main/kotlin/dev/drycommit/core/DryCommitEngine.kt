package dev.drycommit.core

import kotlinx.coroutines.runBlocking
import java.time.Clock

data class ExecutionContext @JvmOverloads constructor(
    val sessionId: String,
    val metadata: Map<String, Any?> = emptyMap(),
)

sealed interface DriverOutcome<out TArtifact> {
    data class Bypass(val reason: String) : DriverOutcome<Nothing>

    data class HardBlocked(
        val blastRadius: BlastRadius,
        val diffs: List<FileDiffPreview> = emptyList(),
        val countsAsStrike: Boolean = true,
    ) : DriverOutcome<Nothing>

    data class Staged<TArtifact>(
        val suggestedVerdict: PolicyVerdict?,
        val blastRadius: BlastRadius,
        val diffs: List<FileDiffPreview>,
        val preStateFingerprints: List<PreStateEntry>,
        val artifact: TArtifact,
    ) : DriverOutcome<TArtifact>
}

interface RehearsalDriver<TArtifact> {
    val driverId: String

    fun supports(toolName: String, args: Map<String, Any?>): Boolean

    suspend fun rehearse(
        toolName: String,
        args: Map<String, Any?>,
        context: ExecutionContext,
    ): DriverOutcome<TArtifact>

    suspend fun verifyPreState(artifact: TArtifact)

    suspend fun commit(artifact: TArtifact): String

    fun discard(artifact: TArtifact) {}
}

sealed interface CountersignDecision {
    data object Approved : CountersignDecision
    data class Rejected(val feedback: String? = null) : CountersignDecision
}

fun interface BlockingCountersignHandler {
    fun decide(
        record: SealedPlanRecord<*>,
        justification: String,
        context: ExecutionContext,
    ): CountersignDecision
}

fun interface HumanCountersignBroker {
    suspend fun requestApproval(
        record: SealedPlanRecord<*>,
        justification: String,
        context: ExecutionContext,
    ): CountersignDecision

    companion object {
        @JvmStatic
        fun blocking(handler: BlockingCountersignHandler): HumanCountersignBroker =
            HumanCountersignBroker { record, justification, context ->
                handler.decide(record, justification, context)
            }
    }
}

private class StagedEnvelope(
    val driver: RehearsalDriver<Any?>,
    val payload: Any?,
)

sealed interface EngineExecutionResult {
    data object Bypassed : EngineExecutionResult
    data class Rehearsed(val receipt: RehearsalReceipt) : EngineExecutionResult
}

/**
 * Central JVM orchestration engine implementing DryCommit's five design invariants.
 * Supports both Kotlin coroutines and blocking Java callers (Spring AI / LangChain4j).
 */
class DryCommitEngine @JvmOverloads constructor(
    drivers: List<RehearsalDriver<*>>,
    val policy: BlastRadiusPolicy = BlastRadiusPolicy(),
    private val countersignBroker: HumanCountersignBroker? = null,
    clock: Clock = Clock.systemUTC(),
    secret: ByteArray? = null,
) : AutoCloseable {

    @Suppress("UNCHECKED_CAST")
    private val drivers: List<RehearsalDriver<Any?>> =
        drivers.map { it as RehearsalDriver<Any?> }

    val circuitBreaker = ThrashingCircuitBreaker(policy.maxRehearsalAttempts)

    private val vault = PlanVault<StagedEnvelope>(
        secret = secret ?: ByteArray(32).also { java.security.SecureRandom().nextBytes(it) },
        defaultTtl = policy.ttl,
        clock = clock,
        onEvict = { record ->
            record.artifact.driver.discard(record.artifact.payload)
        },
    )

    suspend fun executeOrRehearse(
        toolName: String,
        args: Map<String, Any?>,
        context: ExecutionContext,
    ): EngineExecutionResult {
        val driver = drivers.firstOrNull { it.supports(toolName, args) }
            ?: return EngineExecutionResult.Bypassed

        // Invariant 5: short-circuit high-risk tool calls when session circuit is open.
        if (circuitBreaker.isOpen(context.sessionId)) {
            val state = circuitBreaker.getState(context.sessionId)
            return EngineExecutionResult.Rehearsed(
                RehearsalReceipt(
                    toolName = toolName,
                    planToken = null,
                    expiresAtEpochMs = null,
                    policyVerdict = PolicyVerdict.HARD_BLOCKED,
                    errorCode = DryCommitErrorCode.DC_ERR_THRASHING_CIRCUIT_OPEN,
                    blastRadius = BlastRadius(
                        severity = BlastSeverity.CRITICAL,
                        summary = "Session circuit breaker is OPEN after ${state.consecutiveHardBlocks} consecutive HARD_BLOCKED attempts; rehearsal skipped.",
                        metrics = BlastRadiusMetrics(),
                        warnings = listOf(
                            "CRITICAL: ${DryCommitErrorCode.DC_ERR_THRASHING_CIRCUIT_OPEN} - high-risk tool execution halted.",
                        ),
                    ),
                    diffs = emptyList(),
                    agentGuidance = "Circuit breaker is open due to repeated HARD_BLOCKED attempts. Stop retrying destructive actions and ask the user how to proceed.",
                ),
            )
        }

        return when (val outcome = driver.rehearse(toolName, args, context)) {
            is DriverOutcome.Bypass -> EngineExecutionResult.Bypassed
            is DriverOutcome.HardBlocked -> {
                var errorCode: DryCommitErrorCode? = null
                if (outcome.countsAsStrike) {
                    val next = circuitBreaker.recordHardBlocked(context.sessionId, outcome.blastRadius.summary)
                    if (next.open) {
                        errorCode = DryCommitErrorCode.DC_ERR_THRASHING_CIRCUIT_OPEN
                    }
                }
                EngineExecutionResult.Rehearsed(
                    RehearsalReceipt(
                        toolName = toolName,
                        planToken = null,
                        expiresAtEpochMs = null,
                        policyVerdict = PolicyVerdict.HARD_BLOCKED,
                        errorCode = errorCode,
                        blastRadius = outcome.blastRadius,
                        diffs = outcome.diffs,
                    ),
                )
            }
            is DriverOutcome.Staged -> {
                val verdict = policy.evaluate(outcome.blastRadius, outcome.suggestedVerdict)
                if (verdict == PolicyVerdict.HARD_BLOCKED) {
                    driver.discard(outcome.artifact)
                    val next = circuitBreaker.recordHardBlocked(context.sessionId, outcome.blastRadius.summary)
                    return EngineExecutionResult.Rehearsed(
                        RehearsalReceipt(
                            toolName = toolName,
                            planToken = null,
                            expiresAtEpochMs = null,
                            policyVerdict = PolicyVerdict.HARD_BLOCKED,
                            errorCode = if (next.open) DryCommitErrorCode.DC_ERR_THRASHING_CIRCUIT_OPEN else null,
                            blastRadius = outcome.blastRadius,
                            diffs = outcome.diffs,
                        ),
                    )
                }

                val record = vault.seal(
                    SealPlanRequest(
                        sessionId = context.sessionId,
                        toolName = toolName,
                        lockedArgs = args,
                        preStateFingerprints = outcome.preStateFingerprints,
                        policyVerdict = verdict,
                        blastRadius = outcome.blastRadius,
                        diffs = outcome.diffs,
                        artifact = StagedEnvelope(driver, outcome.artifact),
                    ),
                )
                EngineExecutionResult.Rehearsed(
                    RehearsalReceipt(
                        toolName = toolName,
                        planToken = record.planToken,
                        expiresAtEpochMs = record.expiresAtEpochMs,
                        policyVerdict = verdict,
                        blastRadius = record.blastRadius,
                        diffs = record.diffs,
                    ),
                )
            }
        }
    }

    suspend fun commitStagedPlan(
        input: CommitStagedPlanInput,
        context: ExecutionContext,
    ): CommitReceipt {
        val record = vault.beginCommit(input.planToken, context.sessionId)
        val envelope = record.artifact
        var commitStarted = false
        try {
            // Invariant 2: verify pre-state BEFORE asking a human to review.
            envelope.driver.verifyPreState(envelope.payload)

            if (record.policyVerdict == PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN) {
                val broker = countersignBroker
                    ?: run {
                        vault.invalidate(record.planToken)
                        envelope.driver.discard(envelope.payload)
                        throw DryCommitException(
                            DryCommitErrorCode.DC_ERR_HUMAN_REJECTED,
                            "No HumanCountersignBroker is configured; refusing to auto-commit NEEDS_HUMAN_COUNTERSIGN plan '${record.planToken}'.",
                            mapOf("planToken" to record.planToken),
                        )
                    }
                when (val decision = broker.requestApproval(record, input.justification, context)) {
                    is CountersignDecision.Approved -> Unit
                    is CountersignDecision.Rejected -> {
                        vault.invalidate(record.planToken)
                        envelope.driver.discard(envelope.payload)
                        val feedbackSuffix = decision.feedback?.takeIf { it.isNotBlank() }?.let { " Feedback: $it" } ?: ""
                        throw DryCommitException(
                            DryCommitErrorCode.DC_ERR_HUMAN_REJECTED,
                            "Human reviewer rejected staged plan '${record.planToken}'.$feedbackSuffix",
                            mapOf("planToken" to record.planToken, "feedback" to decision.feedback),
                        )
                    }
                }
            }

            // Driver.commit() MUST re-verify fingerprints immediately before mutating state.
            commitStarted = true
            val output = envelope.driver.commit(envelope.payload)
            vault.completeCommit(record.planToken)
            circuitBreaker.recordCleanProgress(context.sessionId)

            return CommitReceipt(
                planToken = record.planToken,
                toolName = record.toolName,
                summary = "Committed '${record.toolName}' plan '${record.planToken}'.",
                output = output,
            )
        } catch (ex: DryCommitException) {
            if (ex.code == DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT) {
                vault.invalidate(record.planToken)
                envelope.driver.discard(envelope.payload)
            } else if (commitStarted) {
                // Side effects may already have been partially or fully applied; never allow replay.
                vault.invalidate(record.planToken)
                envelope.driver.discard(envelope.payload)
            }
            throw ex
        } catch (ex: Throwable) {
            if (commitStarted) {
                vault.invalidate(record.planToken)
                envelope.driver.discard(envelope.payload)
            } else {
                vault.abortCommitToStaged(record.planToken)
            }
            throw ex
        }
    }

    fun executeOrRehearseBlocking(
        toolName: String,
        args: Map<String, Any?>,
        context: ExecutionContext,
    ): EngineExecutionResult = runBlocking { executeOrRehearse(toolName, args, context) }

    fun commitStagedPlanBlocking(
        input: CommitStagedPlanInput,
        context: ExecutionContext,
    ): CommitReceipt = runBlocking { commitStagedPlan(input, context) }

    fun activePlanCount(): Int = vault.size()

    override fun close() {
        vault.close()
    }
}
