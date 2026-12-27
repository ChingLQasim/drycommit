package dev.drycommit.spring;

import dev.drycommit.core.CommitReceipt;
import dev.drycommit.core.CommitStagedPlanInput;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.ExecutionContext;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.definition.ToolDefinition;

import java.util.Objects;

/**
 * The single global commit meta-tool exposed to Spring AI models (Invariant 1: Zero Schema Bloat).
 */
public final class CommitStagedPlanSpringAiToolCallback implements ToolCallback {

    public static final String TOOL_NAME = "commit_staged_plan";

    public static final String INPUT_SCHEMA = """
            {
              "type": "object",
              "additionalProperties": false,
              "required": ["planToken", "justification"],
              "properties": {
                "planToken": {
                  "type": "string",
                  "description": "Exact planToken returned in RehearsalReceipt."
                },
                "justification": {
                  "type": "string",
                  "description": "Concise verification summary explaining why the observed blast radius and diffs are safe and match user intent."
                }
              }
            }
            """;

    private static final ToolDefinition DEFINITION = ToolDefinition.builder()
            .name(TOOL_NAME)
            .description("Commit a previously rehearsed high-risk action using the exact planToken returned in its RehearsalReceipt.")
            .inputSchema(INPUT_SCHEMA)
            .build();

    private final DryCommitEngine engine;

    public CommitStagedPlanSpringAiToolCallback(DryCommitEngine engine) {
        this.engine = Objects.requireNonNull(engine, "engine");
    }

    @Override
    public ToolDefinition getToolDefinition() {
        return DEFINITION;
    }

    @Override
    public String call(String toolInput) {
        return call(toolInput, null);
    }

    @Override
    public String call(String toolInput, ToolContext toolContext) {
        String sessionId = "default-session";
        if (toolContext != null && toolContext.getContext() != null) {
            Object raw = toolContext.getContext().get(DryCommitSpringAiToolCallback.SESSION_ID_CONTEXT_KEY);
            if (raw instanceof String s && !s.isBlank()) {
                sessionId = s;
            }
        }
        CommitStagedPlanInput input = CommitStagedPlanInput.fromJson(toolInput);
        try {
            CommitReceipt receipt = engine.commitStagedPlanBlocking(input, new ExecutionContext(sessionId));
            return receipt.toJson();
        } catch (DryCommitException ex) {
            throw ex;
        }
    }
}
