package dev.drycommit.driver.preflight;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import dev.drycommit.core.CommitStagedPlanInput;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.DryCommitErrorCode;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.EngineExecutionResult;
import dev.drycommit.core.ExecutionContext;
import dev.drycommit.core.PolicyVerdict;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;

class HttpEtagPreflightDriverTest {

    private HttpServer server;
    private URI resourceUri;
    private final AtomicReference<String> storedBody = new AtomicReference<>("{\"status\":\"OPEN\",\"amount\":100}");
    private final AtomicInteger version = new AtomicInteger(1);

    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/orders/1", this::handleOrder);
        server.start();
        resourceUri = URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/orders/1");
    }

    @AfterEach
    void tearDown() {
        if (server != null) {
            server.stop(0);
        }
    }

    private void handleOrder(HttpExchange ex) throws IOException {
        String currentEtag = "\"v" + version.get() + "\"";
        if ("GET".equals(ex.getRequestMethod())) {
            byte[] bytes = storedBody.get().getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("ETag", currentEtag);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(200, bytes.length);
            ex.getResponseBody().write(bytes);
            ex.close();
            return;
        }
        if ("PUT".equals(ex.getRequestMethod())) {
            String ifMatch = ex.getRequestHeaders().getFirst("If-Match");
            if (!currentEtag.equals(ifMatch)) {
                byte[] msg = "ETag mismatch".getBytes(StandardCharsets.UTF_8);
                ex.sendResponseHeaders(412, msg.length);
                ex.getResponseBody().write(msg);
                ex.close();
                return;
            }
            String next = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            storedBody.set(next);
            version.incrementAndGet();
            byte[] resp = next.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("ETag", "\"v" + version.get() + "\"");
            ex.sendResponseHeaders(200, resp.length);
            ex.getResponseBody().write(resp);
            ex.close();
            return;
        }
        ex.sendResponseHeaders(405, -1);
        ex.close();
    }

    @Test
    void rehearsesViaReadOnlyGetAndCommitsWithIfMatch() {
        var spec = new HttpEtagPreflightSpec(
                "update_order",
                "PUT",
                args -> resourceUri,
                args -> (String) args.get("body"),
                "application/json",
                PolicyVerdict.SELF_COMMITTABLE,
                null,
                null
        );
        try (var engine = new DryCommitEngine(List.of(new PreflightQueryDriver(List.of(spec))))) {
            var ctx = new ExecutionContext("sess-http-1");
            String nextBody = "{\"status\":\"PAID\",\"amount\":100}";

            var result = engine.executeOrRehearseBlocking("update_order", Map.of("body", nextBody), ctx);
            assertInstanceOf(EngineExecutionResult.Rehearsed.class, result);
            var receipt = ((EngineExecutionResult.Rehearsed) result).getReceipt();
            assertNotNull(receipt.getPlanToken());
            assertEquals("etag:\"v1\"", receipt.getDiffs().get(0).getPreStateFingerprint());
            // Remote resource must remain untouched during rehearsal.
            assertEquals("{\"status\":\"OPEN\",\"amount\":100}", storedBody.get());

            var commit = engine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(receipt.getPlanToken(), "Mark order 1 as PAID."),
                    ctx
            );
            assertEquals("COMMITTED", commit.getStatus());
            assertEquals(nextBody, storedBody.get());
            assertEquals(2, version.get());
        }
    }

    @Test
    void abortsCommitOnConcurrentEtagDrift() {
        var spec = new HttpEtagPreflightSpec(
                "update_order",
                "PUT",
                args -> resourceUri,
                args -> (String) args.get("body"),
                "application/json",
                PolicyVerdict.SELF_COMMITTABLE,
                null,
                null
        );
        try (var engine = new DryCommitEngine(List.of(new PreflightQueryDriver(List.of(spec))))) {
            var ctx = new ExecutionContext("sess-http-2");
            var result = engine.executeOrRehearseBlocking(
                    "update_order",
                    Map.of("body", "{\"status\":\"PAID\"}"),
                    ctx
            );
            var receipt = ((EngineExecutionResult.Rehearsed) result).getReceipt();

            // Simulate concurrent modification bumping ETag from v1 -> v2.
            storedBody.set("{\"status\":\"CANCELLED\",\"amount\":100}");
            version.incrementAndGet();

            var ex = assertThrows(DryCommitException.class, () -> engine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(receipt.getPlanToken(), "Should detect drift."),
                    ctx
            ));
            assertEquals(DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT, ex.getCode());
            assertEquals("{\"status\":\"CANCELLED\",\"amount\":100}", storedBody.get());
        }
    }
}
