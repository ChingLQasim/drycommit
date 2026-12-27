package dev.drycommit.spring;

import dev.drycommit.core.DryCommitEngine;
import org.springframework.ai.tool.ToolCallback;

import java.util.ArrayList;
import java.util.List;

/**
 * Wraps N business Spring AI ToolCallbacks into N+1 callbacks (Invariant 1: Zero Schema Bloat).
 */
public final class DryCommitSpringAiToolkit {

    private DryCommitSpringAiToolkit() {}

    public static List<ToolCallback> wrap(List<ToolCallback> businessTools, DryCommitEngine engine) {
        List<ToolCallback> wrapped = new ArrayList<>(businessTools.size() + 1);
        for (ToolCallback callback : businessTools) {
            wrapped.add(new DryCommitSpringAiToolCallback(callback, engine));
        }
        wrapped.add(new CommitStagedPlanSpringAiToolCallback(engine));
        return List.copyOf(wrapped);
    }
}
