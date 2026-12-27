import { DryCommitError, DryCommitErrorCode } from './protocol.js'

export interface CircuitState {
  consecutiveHardBlocks: number
  open: boolean
  lastReason?: string
}

export interface ThrashingCircuitBreakerOptions {
  readonly maxRehearsalAttempts?: number
}

/**
 * Prevents runaway agents from endlessly retrying HARD_BLOCKED destructive actions.
 * Once consecutive HARD_BLOCKED attempts reach maxRehearsalAttempts, the session circuit opens.
 */
export class ThrashingCircuitBreaker {
  public readonly maxRehearsalAttempts: number
  private readonly sessions = new Map<string, CircuitState>()

  public constructor(options: ThrashingCircuitBreakerOptions = {}) {
    this.maxRehearsalAttempts = options.maxRehearsalAttempts ?? 3
  }

  public isOpen(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.open === true
  }

  public getState(sessionId: string): Readonly<CircuitState> {
    return (
      this.sessions.get(sessionId) ?? {
        consecutiveHardBlocks: 0,
        open: false,
      }
    )
  }

  public assertClosed(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state?.open) {
      throw new DryCommitError(
        DryCommitErrorCode.THRASHING_CIRCUIT_OPEN,
        `Session '${sessionId}' circuit breaker is OPEN after ${state.consecutiveHardBlocks} consecutive HARD_BLOCKED rehearsal attempts` +
          (state.lastReason ? ` (last reason: ${state.lastReason})` : '') +
          '. Wait for user intervention before running further high-risk actions.',
        {
          sessionId,
          consecutiveHardBlocks: state.consecutiveHardBlocks,
          lastReason: state.lastReason,
        },
      )
    }
  }

  /**
   * Records a HARD_BLOCKED attempt. Returns the updated state, including whether the circuit opened.
   */
  public recordHardBlocked(sessionId: string, reason: string): Readonly<CircuitState> {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = { consecutiveHardBlocks: 0, open: false }
      this.sessions.set(sessionId, state)
    }
    state.consecutiveHardBlocks += 1
    state.lastReason = reason
    if (state.consecutiveHardBlocks >= this.maxRehearsalAttempts) {
      state.open = true
    }
    return { ...state }
  }

  /**
   * Resets the consecutive failure streak when an action proceeds safely while the circuit is closed.
   */
  public recordCleanProgress(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state && !state.open) {
      state.consecutiveHardBlocks = 0
      state.lastReason = undefined
    }
  }

  /**
   * Explicitly resets a session's circuit state (e.g., on a new human user turn).
   */
  public resetSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }
}
