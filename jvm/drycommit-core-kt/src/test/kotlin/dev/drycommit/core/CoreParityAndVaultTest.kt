package dev.drycommit.core

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.charset.StandardCharsets
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset

class CoreParityAndVaultTest {

    @Test
    fun matchesTypeScriptGoldenCanonicalJsonMerkleAndHmacVector() {
        val sessionId = "sess-parity-1"
        val toolName = "jdbc_execute"
        val lockedArgs = mapOf<String, Any?>(
            "z" to listOf(1, true, null, mapOf("b" to "hi", "a" to 2.5)),
            "a" to "text\n\"quoted\"",
        )
        val entries = listOf(
            PreStateEntry("orders:2", "sha256:bbbb"),
            PreStateEntry("orders:1", "sha256:aaaa"),
            PreStateEntry("orders:3", "sha256:cccc"),
        )
        val expiresAt = 1798344300000L
        val secret = "0123456789abcdef0123456789abcdef".toByteArray(StandardCharsets.UTF_8)

        val expectedCanon = """{"a":"text\n\"quoted\"","z":[1,true,null,{"a":2.5,"b":"hi"}]}"""
        val expectedMerkle = "71b3002b97838cd1a16ba183ac4c222705f4f24dcaa0ef42894f2e272834381b"
        val expectedSig = "544c2301c48238c13b8a547fc812df5d9de9561888921a7dbd04d28a4e29000a"

        assertEquals(expectedCanon, CanonicalJson.stringify(lockedArgs))
        assertEquals(expectedMerkle, PreStateMerkle.computeRoot(entries))

        PlanVault<Unit>(secret = secret).use { vault ->
            val actualSig = vault.computeSignature(sessionId, toolName, lockedArgs, expectedMerkle, expiresAt)
            assertEquals(expectedSig, actualSig)
        }

        // Boundary numbers must align with JS JSON.stringify / packages/core-ts.
        // Note: tiny subnormals beyond Double.MIN_VALUE (e.g., 2 * Double.MIN_VALUE, which formats
        // as 9.9e-324 on JDK 19+ Schubfach vs 1e-323 in ECMA-262) intentionally delegate to
        // Double.toString as documented in CanonicalJson KDoc and HANDOFF.md.
        val boundaryNumbers = linkedMapOf<String, Any?>(
            "bigSci" to 1e21,
            "bigPlain" to 1e20,
            "maxSubnormal" to java.lang.Double.longBitsToDouble(0x000fffffffffffffL),
            "maxValue" to Double.MAX_VALUE,
            "minNormal" to java.lang.Double.MIN_NORMAL,
            "minSubnormal" to Double.MIN_VALUE,
            "negMinSubnormal" to -Double.MIN_VALUE,
            "smallPlain" to 1e-4,
            "smallSix" to 1e-6,
            "smallSci" to 1e-7,
            "negZero" to -0.0,
            "pow63" to 9223372036854775808.0,
        )
        assertEquals(
            """{"bigPlain":100000000000000000000,"bigSci":1e+21,"maxSubnormal":2.225073858507201e-308,"maxValue":1.7976931348623157e+308,"minNormal":2.2250738585072014e-308,"minSubnormal":5e-324,"negMinSubnormal":-5e-324,"negZero":0,"pow63":9223372036854776000,"smallPlain":0.0001,"smallSci":1e-7,"smallSix":0.000001}""",
            CanonicalJson.stringify(boundaryNumbers),
        )
    }

    @Test
    fun enforcesTtlSessionBindingAndConcurrentSingleUse() = runBlocking {
        var nowMs = 1_000_000L
        val mutableClock = object : Clock() {
            override fun getZone() = ZoneOffset.UTC
            override fun withZone(zone: java.time.ZoneId) = this
            override fun instant() = Instant.ofEpochMilli(nowMs)
        }

        PlanVault<String>(
            defaultTtl = Duration.ofSeconds(10),
            clock = mutableClock,
        ).use { vault ->
            val record = vault.seal(
                SealPlanRequest(
                    sessionId = "sess-a",
                    toolName = "jdbc_execute",
                    lockedArgs = mapOf("sql" to "UPDATE t SET x=1 WHERE id=1"),
                    preStateFingerprints = listOf(PreStateEntry("t[id=1]", "sha256:abc")),
                    policyVerdict = PolicyVerdict.SELF_COMMITTABLE,
                    blastRadius = BlastRadius(BlastSeverity.LOW, "Updates 1 row", BlastRadiusMetrics(filesModified = 1)),
                    diffs = emptyList(),
                    artifact = "payload",
                ),
            )

            // Cross-session access must fail.
            val crossEx = assertThrows(DryCommitException::class.java) {
                vault.peek(record.planToken, "sess-b")
            }
            assertEquals(DryCommitErrorCode.DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED, crossEx.code)

            // Concurrent beginCommit race: exactly one caller wins.
            val results = (1..8).map {
                async {
                    try {
                        vault.beginCommit(record.planToken, "sess-a")
                        true
                    } catch (ex: DryCommitException) {
                        assertEquals(DryCommitErrorCode.DC_ERR_TOKEN_ALREADY_CONSUMED, ex.code)
                        false
                    }
                }
            }.awaitAll()
            assertEquals(1, results.count { it })

            vault.completeCommit(record.planToken)

            // New token expires cleanly after TTL.
            val expiring = vault.seal(
                SealPlanRequest(
                    sessionId = "sess-a",
                    toolName = "jdbc_execute",
                    lockedArgs = mapOf("sql" to "UPDATE t SET x=2 WHERE id=1"),
                    preStateFingerprints = emptyList(),
                    policyVerdict = PolicyVerdict.SELF_COMMITTABLE,
                    blastRadius = BlastRadius(BlastSeverity.LOW, "Updates 1 row", BlastRadiusMetrics()),
                    diffs = emptyList(),
                    artifact = "expiring",
                ),
            )
            nowMs += 10_001L
            val ttlEx = assertThrows(DryCommitException::class.java) {
                vault.peek(expiring.planToken, "sess-a")
            }
            assertEquals(DryCommitErrorCode.DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED, ttlEx.code)
        }
    }

    @Test
    fun evaluatesPolicyDslAndThrashingCircuitBreaker() {
        val policy = dryCommitPolicy {
            maxRehearsalAttempts = 2
            maxAutoDeletedEntities = 1
            hardBlockWhen { br -> if (br.summary.contains("DROP")) "DDL forbidden" else null }
        }
        assertEquals(
            PolicyVerdict.HARD_BLOCKED,
            policy.evaluate(BlastRadius(BlastSeverity.LOW, "DROP TABLE x", BlastRadiusMetrics())),
        )
        assertEquals(
            PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN,
            policy.evaluate(BlastRadius(BlastSeverity.LOW, "Deletes 2 rows", BlastRadiusMetrics(filesDeleted = 2))),
        )
        assertEquals(
            PolicyVerdict.SELF_COMMITTABLE,
            policy.evaluate(BlastRadius(BlastSeverity.LOW, "Deletes 1 row", BlastRadiusMetrics(filesDeleted = 1))),
        )

        val cb = ThrashingCircuitBreaker(policy.maxRehearsalAttempts)
        assertFalse(cb.recordHardBlocked("s1", "err1").open)
        assertTrue(cb.recordHardBlocked("s1", "err2").open)
        assertThrows(DryCommitException::class.java) { cb.assertClosed("s1") }
    }

    @Test
    fun roundTripsRehearsalReceiptJsonAndRejectsExtraCommitArgs() {
        val receipt = RehearsalReceipt(
            toolName = "jdbc_execute",
            planToken = "pln_abc_123",
            expiresAtEpochMs = 1798344300000L,
            policyVerdict = PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN,
            blastRadius = BlastRadius(
                severity = BlastSeverity.HIGH,
                summary = "Modifies 2 rows",
                metrics = BlastRadiusMetrics(filesModified = 2, droppedExports = listOf("foo"), shrinkagePercent = 40.0),
                warnings = listOf("WARNING: Check rows"),
            ),
            diffs = listOf(FileDiffPreview("orders[id=1]", ChangeType.MODIFY, "sha256:111", "balance: 500 -> 0")),
        )
        val parsed = RehearsalReceipt.fromJson(receipt.toJson())
        assertEquals(receipt, parsed)

        assertThrows(IllegalArgumentException::class.java) {
            CommitStagedPlanInput.fromJson("""{"planToken":"p","justification":"j","sql":"DROP TABLE x"}""")
        }
    }

    @Test
    fun protectsCommittingRecordsAndSkipsOnEvictForConsumed() {
        var nowMs = 1_000_000L
        val mutableClock = object : Clock() {
            override fun getZone() = ZoneOffset.UTC
            override fun withZone(zone: java.time.ZoneId) = this
            override fun instant() = Instant.ofEpochMilli(nowMs)
        }
        val evicted = mutableListOf<String>()

        PlanVault<String>(
            defaultTtl = Duration.ofSeconds(1),
            maxActivePerSession = 2,
            clock = mutableClock,
            onEvict = { evicted.add(it.planToken) },
        ).use { vault ->
            val base = SealPlanRequest(
                sessionId = "sess-evict",
                toolName = "t",
                lockedArgs = emptyMap(),
                preStateFingerprints = emptyList(),
                policyVerdict = PolicyVerdict.SELF_COMMITTABLE,
                blastRadius = BlastRadius(BlastSeverity.LOW, "ok", BlastRadiusMetrics()),
                diffs = emptyList(),
                artifact = "a",
            )
            val committing = vault.seal(base)
            vault.beginCommit(committing.planToken, "sess-evict")
            val second = vault.seal(base)
            val third = vault.seal(base)
            assertEquals(listOf(second.planToken), evicted)

            nowMs += 2_000L
            assertEquals(1, vault.pruneExpired())
            assertEquals(listOf(second.planToken, third.planToken), evicted)

            vault.completeCommit(committing.planToken)
            assertEquals(1, vault.pruneExpired())
            assertEquals(listOf(second.planToken, third.planToken), evicted)
        }
    }

    @Test
    fun failsClosedWithoutBrokerAndInvalidatesTokenWhenCommitThrows() {
        var commitAttempts = 0
        var shouldFailCommit = false
        var driverVerdict = PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN
        var driverSeverity = BlastSeverity.HIGH
        val fakeDriver = object : RehearsalDriver<String> {
            override val driverId = "fake"
            override fun supports(toolName: String, args: Map<String, Any?>) = true
            override suspend fun rehearse(toolName: String, args: Map<String, Any?>, context: ExecutionContext) =
                DriverOutcome.Staged(
                    suggestedVerdict = driverVerdict,
                    blastRadius = BlastRadius(driverSeverity, "Mutation", BlastRadiusMetrics(filesModified = 1)),
                    diffs = emptyList(),
                    preStateFingerprints = emptyList(),
                    artifact = "payload",
                )
            override suspend fun verifyPreState(artifact: String) {}
            override suspend fun commit(artifact: String): String {
                commitAttempts++
                if (shouldFailCommit) throw RuntimeException("upstream timeout after mutation")
                return "ok"
            }
        }

        DryCommitEngine(listOf(fakeDriver)).use { engine ->
            val ctx = ExecutionContext("sess-engine")
            val r1 = (engine.executeOrRehearseBlocking("mutate", emptyMap(), ctx) as EngineExecutionResult.Rehearsed).receipt
            val unattendedEx = assertThrows(DryCommitException::class.java) {
                engine.commitStagedPlanBlocking(CommitStagedPlanInput(r1.planToken!!, "Try unattended"), ctx)
            }
            assertEquals(DryCommitErrorCode.DC_ERR_HUMAN_REJECTED, unattendedEx.code)
            assertEquals(0, commitAttempts)

            // When commit() throws, token must be invalidated so retry cannot double-apply side effects.
            driverVerdict = PolicyVerdict.SELF_COMMITTABLE
            driverSeverity = BlastSeverity.LOW
            shouldFailCommit = true
            val r2 = (engine.executeOrRehearseBlocking("mutate", emptyMap(), ctx) as EngineExecutionResult.Rehearsed).receipt
            assertThrows(RuntimeException::class.java) {
                engine.commitStagedPlanBlocking(CommitStagedPlanInput(r2.planToken!!, "Commit once"), ctx)
            }
            assertEquals(1, commitAttempts)

            val replayEx = assertThrows(DryCommitException::class.java) {
                engine.commitStagedPlanBlocking(CommitStagedPlanInput(r2.planToken!!, "Retry commit"), ctx)
            }
            assertEquals(DryCommitErrorCode.DC_ERR_TOKEN_ALREADY_CONSUMED, replayEx.code)
            assertEquals(1, commitAttempts)
        }
    }
}
