package dev.drycommit.core

import java.util.concurrent.ConcurrentHashMap

data class CircuitState(
    val consecutiveHardBlocks: Int = 0,
    val open: Boolean = false,
    val lastReason: String? = null,
)

/**
 * Prevents runaway agents from endlessly retrying HARD_BLOCKED destructive actions.
 * Once consecutive HARD_BLOCKED attempts reach [maxRehearsalAttempts], the session circuit opens.
 */
class ThrashingCircuitBreaker(
    val maxRehearsalAttempts: Int = 3,
) {
    private val sessions = ConcurrentHashMap<String, CircuitState>()

    fun isOpen(sessionId: String): Boolean = sessions[sessionId]?.open == true

    fun getState(sessionId: String): CircuitState = sessions[sessionId] ?: CircuitState()

    fun assertClosed(sessionId: String) {
        val state = sessions[sessionId]
        if (state != null && state.open) {
            val detail = if (state.lastReason != null) " (last reason: ${state.lastReason})" else ""
            throw DryCommitException(
                DryCommitErrorCode.DC_ERR_THRASHING_CIRCUIT_OPEN,
                "Session '$sessionId' circuit breaker is OPEN after ${state.consecutiveHardBlocks} consecutive HARD_BLOCKED rehearsal attempts$detail. Wait for user intervention before running further high-risk actions.",
                mapOf(
                    "sessionId" to sessionId,
                    "consecutiveHardBlocks" to state.consecutiveHardBlocks,
                    "lastReason" to state.lastReason,
                ),
            )
        }
    }

    fun recordHardBlocked(sessionId: String, reason: String): CircuitState {
        return sessions.compute(sessionId) { _, prev ->
            val current = prev ?: CircuitState()
            val nextCount = current.consecutiveHardBlocks + 1
            CircuitState(
                consecutiveHardBlocks = nextCount,
                open = nextCount >= maxRehearsalAttempts,
                lastReason = reason,
            )
        }!!
    }

    fun recordCleanProgress(sessionId: String) {
        sessions.computeIfPresent(sessionId) { _, current ->
            if (current.open) current else CircuitState()
        }
    }

    fun resetSession(sessionId: String) {
        sessions.remove(sessionId)
    }
}
