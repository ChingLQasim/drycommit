package dev.drycommit.driver.preflight;

import dev.drycommit.core.DriverOutcome;
import dev.drycommit.core.ExecutionContext;
import dev.drycommit.core.RehearsalDriver;
import kotlin.coroutines.Continuation;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Rehearsal driver for stateless microservice operations backed by declarative read-before-write specs.
 */
public final class PreflightQueryDriver implements RehearsalDriver<PreflightQueryDriver.PreflightArtifact> {

    public record PreflightArtifact(
            PreflightOperationSpec<Object> spec,
            Map<String, Object> lockedArgs,
            Object snapshot
    ) {}

    private final Map<String, PreflightOperationSpec<Object>> specs = new ConcurrentHashMap<>();

    public PreflightQueryDriver() {}

    public PreflightQueryDriver(List<PreflightOperationSpec<?>> initialSpecs) {
        for (PreflightOperationSpec<?> spec : initialSpecs) {
            register(spec);
        }
    }

    @SuppressWarnings("unchecked")
    public void register(PreflightOperationSpec<?> spec) {
        specs.put(spec.toolName(), (PreflightOperationSpec<Object>) spec);
    }

    @Override
    @NotNull
    public String getDriverId() {
        return "preflight-query";
    }

    @Override
    public boolean supports(@NotNull String toolName, @NotNull Map<String, ?> args) {
        return specs.containsKey(toolName);
    }

    @Override
    @Nullable
    public Object rehearse(
            @NotNull String toolName,
            @NotNull Map<String, ?> args,
            @NotNull ExecutionContext context,
            @NotNull Continuation<? super DriverOutcome<? extends PreflightArtifact>> continuation
    ) {
        PreflightOperationSpec<Object> spec = specs.get(toolName);
        if (spec == null) {
            return new DriverOutcome.Bypass("No preflight spec registered for " + toolName);
        }
        Map<String, Object> typedArgs = copyArgs(args);
        PreflightProbeResult<Object> probe = spec.probe(typedArgs, context);
        return switch (probe) {
            case PreflightProbeResult.Bypass<Object> b -> new DriverOutcome.Bypass(b.reason());
            case PreflightProbeResult.HardBlocked<Object> h ->
                    new DriverOutcome.HardBlocked(h.blastRadius(), h.diffs(), h.countsAsStrike());
            case PreflightProbeResult.Captured<Object> c ->
                    new DriverOutcome.Staged<>(
                            c.suggestedVerdict(),
                            c.blastRadius(),
                            c.diffs(),
                            c.preStateFingerprints(),
                            new PreflightArtifact(spec, typedArgs, c.snapshot())
                    );
        };
    }

    @Override
    @Nullable
    public Object verifyPreState(
            @NotNull PreflightArtifact artifact,
            @NotNull Continuation<? super kotlin.Unit> continuation
    ) {
        artifact.spec().verifyPreState(artifact.snapshot());
        return kotlin.Unit.INSTANCE;
    }

    @Override
    @Nullable
    public Object commit(
            @NotNull PreflightArtifact artifact,
            @NotNull Continuation<? super String> continuation
    ) {
        artifact.spec().verifyPreState(artifact.snapshot());
        return artifact.spec().commit(artifact.lockedArgs(), artifact.snapshot());
    }

    @Override
    public void discard(@NotNull PreflightArtifact artifact) {
        // Stateless preflight snapshots hold no locks or temp resources.
    }

    private static Map<String, Object> copyArgs(Map<String, ?> args) {
        Map<String, Object> copy = new java.util.LinkedHashMap<>();
        for (Map.Entry<String, ?> entry : args.entrySet()) {
            copy.put(entry.getKey(), entry.getValue());
        }
        return copy;
    }
}
