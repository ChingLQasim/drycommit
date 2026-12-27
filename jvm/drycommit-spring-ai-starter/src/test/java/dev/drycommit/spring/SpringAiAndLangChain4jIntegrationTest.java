package dev.drycommit.spring;

import dev.drycommit.core.CanonicalJson;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.DryCommitErrorCode;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.RehearsalReceipt;
import dev.drycommit.driver.jdbc.JdbcSavepointDriver;
import dev.langchain4j.agent.tool.ToolExecutionRequest;
import dev.langchain4j.agent.tool.ToolSpecification;
import dev.langchain4j.model.chat.request.json.JsonObjectSchema;
import dev.langchain4j.service.tool.ToolExecutor;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.definition.ToolDefinition;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

class SpringAiAndLangChain4jIntegrationTest {

    private JdbcDataSource dataSource;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:starter_" + UUID.randomUUID().toString().replace("-", "") + ";DB_CLOSE_DELAY=-1");
        dataSource.setUser("sa");
        dataSource.setPassword("");

        try (Connection conn = dataSource.getConnection(); Statement st = conn.createStatement()) {
            st.execute("CREATE TABLE wallets (id INT PRIMARY KEY, balance INT)");
            st.execute("INSERT INTO wallets VALUES (1, 1000)");
        }
    }

    private int readBalance() throws Exception {
        try (Connection conn = dataSource.getConnection();
             Statement st = conn.createStatement();
             ResultSet rs = st.executeQuery("SELECT balance FROM wallets WHERE id = 1")) {
            assertTrue(rs.next());
            return rs.getInt(1);
        }
    }

    @Test
    void springAiToolkitPreservesZeroSchemaBloatAndRehearsesThenCommits() throws Exception {
        var delegateCalls = new AtomicInteger(0);
        ToolDefinition sqlDef = ToolDefinition.builder()
                .name("jdbc_execute")
                .description("Execute SQL mutation")
                .inputSchema("{\"type\":\"object\",\"properties\":{\"sql\":{\"type\":\"string\"}}}")
                .build();
        ToolCallback rawSql = new ToolCallback() {
            @Override
            public ToolDefinition getToolDefinition() {
                return sqlDef;
            }

            @Override
            public String call(String toolInput) {
                delegateCalls.incrementAndGet();
                return "RAW_EXECUTED";
            }
        };

        try (var engine = new DryCommitEngine(List.of(new JdbcSavepointDriver(dataSource)))) {
            List<ToolCallback> tools = DryCommitSpringAiToolkit.wrap(List.of(rawSql), engine);
            // Invariant 1: N business tools -> N + 1 tools (zero per-tool dry_run/commit copies).
            assertEquals(2, tools.size());
            assertEquals("jdbc_execute", tools.get(0).getToolDefinition().name());
            assertEquals("commit_staged_plan", tools.get(1).getToolDefinition().name());

            var toolCtx = new ToolContext(Map.of(DryCommitSpringAiToolCallback.SESSION_ID_CONTEXT_KEY, "spring-sess-1"));
            String receiptJson = tools.get(0).call(
                    "{\"sql\":\"UPDATE wallets SET balance = 750 WHERE id = 1\"}",
                    toolCtx
            );
            assertEquals(0, delegateCalls.get());
            assertEquals(1000, readBalance());

            RehearsalReceipt receipt = RehearsalReceipt.fromJson(receiptJson);
            assertEquals("REHEARSAL_ONLY_NOT_COMMITTED", receipt.getExecutionPhase());
            assertNotNull(receipt.getPlanToken());

            String commitJson = tools.get(1).call(
                    CanonicalJson.stringify(Map.of(
                            "planToken", receipt.getPlanToken(),
                            "justification", "Update wallet 1 balance to 750."
                    )),
                    toolCtx
            );
            assertTrue(commitJson.contains("COMMITTED"));
            assertEquals(750, readBalance());

            // Replay blocked.
            var ex = assertThrows(DryCommitException.class, () -> tools.get(1).call(
                    CanonicalJson.stringify(Map.of(
                            "planToken", receipt.getPlanToken(),
                            "justification", "Replay"
                    )),
                    toolCtx
            ));
            assertEquals(DryCommitErrorCode.DC_ERR_TOKEN_ALREADY_CONSUMED, ex.getCode());
        }
    }

    @Test
    void langChain4jToolkitWrapsInPlaceAndRehearsesThenCommits() throws Exception {
        var delegateCalls = new AtomicInteger(0);
        ToolSpecification sqlSpec = ToolSpecification.builder()
                .name("jdbc_execute")
                .description("Execute SQL mutation")
                .parameters(JsonObjectSchema.builder().addStringProperty("sql", "SQL statement").required("sql").build())
                .build();
        Map<ToolSpecification, ToolExecutor> business = new LinkedHashMap<>();
        business.put(sqlSpec, (req, memoryId) -> {
            delegateCalls.incrementAndGet();
            return "RAW_EXECUTED";
        });

        try (var engine = new DryCommitEngine(List.of(new JdbcSavepointDriver(dataSource)))) {
            Map<ToolSpecification, ToolExecutor> wrapped = DryCommitLangChain4jToolkit.wrap(business, engine);
            assertEquals(2, wrapped.size());

            var sqlExec = wrapped.get(sqlSpec);
            var commitExec = wrapped.get(DryCommitLangChain4jToolkit.COMMIT_STAGED_PLAN_SPEC);

            String receiptJson = sqlExec.execute(
                    ToolExecutionRequest.builder()
                            .id("req-1")
                            .name("jdbc_execute")
                            .arguments("{\"sql\":\"UPDATE wallets SET balance = 600 WHERE id = 1\"}")
                            .build(),
                    "lc4j-sess-1"
            );
            assertEquals(0, delegateCalls.get());
            assertEquals(1000, readBalance());

            RehearsalReceipt receipt = RehearsalReceipt.fromJson(receiptJson);
            String commitJson = commitExec.execute(
                    ToolExecutionRequest.builder()
                            .id("req-2")
                            .name("commit_staged_plan")
                            .arguments(CanonicalJson.stringify(Map.of(
                                    "planToken", receipt.getPlanToken(),
                                    "justification", "Update wallet 1 balance to 600."
                            )))
                            .build(),
                    "lc4j-sess-1"
            );
            assertTrue(commitJson.contains("COMMITTED"));
            assertEquals(600, readBalance());
        }
    }
}
