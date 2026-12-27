package dev.drycommit.spring;

import dev.drycommit.core.CanonicalJson;
import dev.drycommit.core.CommitStagedPlanInput;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.EngineExecutionResult;
import dev.drycommit.core.ExecutionContext;
import dev.langchain4j.agent.tool.ToolExecutionRequest;
import dev.langchain4j.agent.tool.ToolSpecification;
import dev.langchain4j.model.chat.request.json.JsonObjectSchema;
import dev.langchain4j.service.tool.ToolExecutor;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Wraps LangChain4j tool specifications and executors in place, adding only the single global
 * commit_staged_plan meta-tool (Invariant 1: Zero Schema Bloat).
 */
public final class DryCommitLangChain4jToolkit {

    public static final ToolSpecification COMMIT_STAGED_PLAN_SPEC = ToolSpecification.builder()
            .name("commit_staged_plan")
            .description("Commit a previously rehearsed high-risk action using the exact planToken returned in its RehearsalReceipt.")
            .parameters(JsonObjectSchema.builder()
                    .addStringProperty("planToken", "Exact planToken returned in RehearsalReceipt.")
                    .addStringProperty("justification", "Concise verification summary explaining why the observed blast radius and diffs are safe and match user intent.")
                    .required("planToken", "justification")
                    .additionalProperties(false)
                    .build())
            .build();

    private DryCommitLangChain4jToolkit() {}

    public static Map<ToolSpecification, ToolExecutor> wrap(
            Map<ToolSpecification, ToolExecutor> businessTools,
            DryCommitEngine engine
    ) {
        Map<ToolSpecification, ToolExecutor> result = new LinkedHashMap<>();
        for (Map.Entry<ToolSpecification, ToolExecutor> entry : businessTools.entrySet()) {
            ToolSpecification spec = entry.getKey();
            ToolExecutor delegate = entry.getValue();
            result.put(spec, (ToolExecutionRequest request, Object memoryId) -> {
                String sessionId = memoryId != null ? memoryId.toString() : "default-session";
                Map<String, Object> args = (request.arguments() == null || request.arguments().isBlank())
                        ? Collections.emptyMap()
                        : CanonicalJson.parseObject(request.arguments());
                EngineExecutionResult outcome = engine.executeOrRehearseBlocking(
                        spec.name(),
                        args,
                        new ExecutionContext(sessionId)
                );
                if (outcome instanceof EngineExecutionResult.Rehearsed rehearsed) {
                    return rehearsed.getReceipt().toJson();
                }
                return delegate.execute(request, memoryId);
            });
        }

        result.put(COMMIT_STAGED_PLAN_SPEC, (ToolExecutionRequest request, Object memoryId) -> {
            String sessionId = memoryId != null ? memoryId.toString() : "default-session";
            CommitStagedPlanInput input = CommitStagedPlanInput.fromJson(request.arguments());
            return engine.commitStagedPlanBlocking(input, new ExecutionContext(sessionId)).toJson();
        });

        return Collections.unmodifiableMap(result);
    }
}
