package dev.drycommit.spring;

import dev.drycommit.core.CanonicalJson;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.EngineExecutionResult;
import dev.drycommit.core.ExecutionContext;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.definition.ToolDefinition;
import org.springframework.ai.tool.metadata.ToolMetadata;

import java.util.Collections;
import java.util.Map;
import java.util.Objects;

/**
 * Wraps a Spring AI ToolCallback to intercept high-risk calls via DryCommitEngine
 * while keeping the original ToolDefinition completely unchanged (Invariant 1).
 */
public final class DryCommitSpringAiToolCallback implements ToolCallback {

    public static final String SESSION_ID_CONTEXT_KEY = "drycommit.sessionId";

    private final ToolCallback delegate;
    private final DryCommitEngine engine;

    public DryCommitSpringAiToolCallback(ToolCallback delegate, DryCommitEngine engine) {
        this.delegate = Objects.requireNonNull(delegate, "delegate");
        this.engine = Objects.requireNonNull(engine, "engine");
    }

    @Override
    public ToolDefinition getToolDefinition() {
        return delegate.getToolDefinition();
    }

    @Override
    public ToolMetadata getToolMetadata() {
        return delegate.getToolMetadata();
    }

    @Override
    public String call(String toolInput) {
        return call(toolInput, null);
    }

    @Override
    public String call(String toolInput, ToolContext toolContext) {
        Map<String, Object> args = parseArgs(toolInput);
        ExecutionContext execCtx = resolveContext(toolContext);
        String toolName = delegate.getToolDefinition().name();

        EngineExecutionResult result = engine.executeOrRehearseBlocking(toolName, args, execCtx);
        if (result instanceof EngineExecutionResult.Rehearsed rehearsed) {
            // Invariant 3: return normal observation JSON instead of throwing an error.
            return rehearsed.getReceipt().toJson();
        }
        return delegate.call(toolInput, toolContext);
    }

    private static Map<String, Object> parseArgs(String toolInput) {
        if (toolInput == null || toolInput.isBlank()) {
            return Collections.emptyMap();
        }
        return CanonicalJson.parseObject(toolInput);
    }

    private static ExecutionContext resolveContext(ToolContext toolContext) {
        if (toolContext != null && toolContext.getContext() != null) {
            Object rawSession = toolContext.getContext().get(SESSION_ID_CONTEXT_KEY);
            if (rawSession instanceof String s && !s.isBlank()) {
                return new ExecutionContext(s, toolContext.getContext());
            }
        }
        return new ExecutionContext("default-session");
    }
}
