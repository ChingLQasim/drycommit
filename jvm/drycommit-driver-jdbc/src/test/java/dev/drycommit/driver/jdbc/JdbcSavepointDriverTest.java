package dev.drycommit.driver.jdbc;

import dev.drycommit.core.CommitStagedPlanInput;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.DryCommitErrorCode;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.EngineExecutionResult;
import dev.drycommit.core.ExecutionContext;
import dev.drycommit.core.PolicyVerdict;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

class JdbcSavepointDriverTest {

    private JdbcDataSource dataSource;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:drycommit_" + UUID.randomUUID().toString().replace("-", "") + ";DB_CLOSE_DELAY=-1");
        dataSource.setUser("sa");
        dataSource.setPassword("");

        try (Connection conn = dataSource.getConnection(); Statement st = conn.createStatement()) {
            st.execute("CREATE TABLE accounts (id INT PRIMARY KEY, tier VARCHAR(16), balance INT)");
            st.execute("INSERT INTO accounts VALUES (1, 'TEST', 500)");
            st.execute("INSERT INTO accounts VALUES (2, 'PROD', 1000)");
        }
    }

    private int readBalance(int id) throws Exception {
        try (Connection conn = dataSource.getConnection();
             var ps = conn.prepareStatement("SELECT balance FROM accounts WHERE id = ?")) {
            ps.setInt(1, id);
            try (ResultSet rs = ps.executeQuery()) {
                assertTrue(rs.next());
                return rs.getInt(1);
            }
        }
    }

    @Test
    void blocksUnboundedDeleteAndTautologyUpdateAndOpensCircuit() {
        var driver = new JdbcSavepointDriver(dataSource);
        try (var engine = new DryCommitEngine(List.of(driver))) {
            var ctx = new ExecutionContext("sess-sql-block");

            var r1 = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "jdbc_execute",
                    Map.of("sql", "DELETE FROM accounts"),
                    ctx
            )).getReceipt();
            assertEquals(PolicyVerdict.HARD_BLOCKED, r1.getPolicyVerdict());
            assertNull(r1.getPlanToken());

            var r2 = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "jdbc_execute",
                    Map.of("sql", "UPDATE accounts SET balance = 0 WHERE 1 = 1"),
                    ctx
            )).getReceipt();
            assertEquals(PolicyVerdict.HARD_BLOCKED, r2.getPolicyVerdict());

            var r3 = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "jdbc_execute",
                    Map.of("sql", "DROP TABLE accounts"),
                    ctx
            )).getReceipt();
            assertEquals(PolicyVerdict.HARD_BLOCKED, r3.getPolicyVerdict());
            assertEquals(DryCommitErrorCode.DC_ERR_THRASHING_CIRCUIT_OPEN, r3.getErrorCode());
        }
    }

    @Test
    void rehearsesInSavepointWithoutMutatingOrHoldingLocksThenCommits() throws Exception {
        var driver = new JdbcSavepointDriver(dataSource, Set.of("jdbc_execute"), Set.of(), 100, 10);
        try (var engine = new DryCommitEngine(List.of(driver))) {
            var ctx = new ExecutionContext("sess-sql-ok");

            var rehearse = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "jdbc_execute",
                    Map.of(
                            "sql", "UPDATE accounts SET balance = balance - ? WHERE tier = ?",
                            "params", List.of(100, "TEST")
                    ),
                    ctx
            )).getReceipt();

            assertEquals(PolicyVerdict.SELF_COMMITTABLE, rehearse.getPolicyVerdict());
            assertEquals(1, rehearse.getBlastRadius().getMetrics().getFilesModified());
            assertTrue(rehearse.getDiffs().get(0).getPreview().contains("500 -> 400"));

            // Real table must remain untouched immediately after rehearsal.
            assertEquals(500, readBalance(1));

            // Commit succeeds and updates only tier='TEST'.
            var commit = engine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(rehearse.getPlanToken(), "Charge test account 100."),
                    ctx
            );
            assertEquals("COMMITTED", commit.getStatus());
            assertEquals(400, readBalance(1));
            assertEquals(1000, readBalance(2));

            // Replay blocked.
            var replay = assertThrows(DryCommitException.class, () -> engine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(rehearse.getPlanToken(), "Replay"),
                    ctx
            ));
            assertEquals(DryCommitErrorCode.DC_ERR_TOKEN_ALREADY_CONSUMED, replay.getCode());
        }
    }

    @Test
    void abortsCommitOnConcurrentRowDrift() throws Exception {
        var driver = new JdbcSavepointDriver(dataSource);
        try (var engine = new DryCommitEngine(List.of(driver))) {
            var ctx = new ExecutionContext("sess-sql-drift");

            var rehearse = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "jdbc_execute",
                    Map.of("sql", "UPDATE accounts SET balance = balance - 100 WHERE tier = 'TEST'"),
                    ctx
            )).getReceipt();

            // Concurrent update modifies row id=1 before commit_staged_plan runs.
            try (Connection conn = dataSource.getConnection(); Statement st = conn.createStatement()) {
                st.execute("UPDATE accounts SET balance = 999 WHERE id = 1");
            }

            var ex = assertThrows(DryCommitException.class, () -> engine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(rehearse.getPlanToken(), "Should detect drift."),
                    ctx
            ));
            assertEquals(DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT, ex.getCode());
            assertEquals(999, readBalance(1));
        }
    }
}
