package dev.drycommit.driver.preflight;

import dev.drycommit.core.ExecutionContext;

import java.util.Map;

/**
 * Declarative specification for rehearsing a stateless microservice mutation via read-before-write probing.
 */
public interface PreflightOperationSpec<S> {

    String toolName();

    PreflightProbeResult<S> probe(Map<String, Object> args, ExecutionContext context);

    void verifyPreState(S snapshot);

    String commit(Map<String, Object> args, S snapshot);
}
