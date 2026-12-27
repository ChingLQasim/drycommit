package dev.drycommit.driver.k8s;

import dev.drycommit.core.BlastRadius;
import dev.drycommit.core.BlastRadiusMetrics;
import dev.drycommit.core.BlastSeverity;
import dev.drycommit.core.ChangeType;
import dev.drycommit.core.DriverOutcome;
import dev.drycommit.core.DryCommitErrorCode;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.ExecutionContext;
import dev.drycommit.core.FileDiffPreview;
import dev.drycommit.core.PolicyVerdict;
import dev.drycommit.core.PreStateEntry;
import dev.drycommit.core.RehearsalDriver;
import kotlin.coroutines.Continuation;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/**
 * Rehearsal driver using Kubernetes server-side dryRun=All validation and resourceVersion CAS checks.
 */
public final class KubernetesDryRunDriver implements RehearsalDriver<KubernetesDryRunDriver.K8sArtifact> {

    public static final String DEFAULT_TOOL_NAME = "k8s_mutate";
    public static final Set<String> DEFAULT_PROTECTED_NAMESPACES = Set.of(
            "kube-system", "kube-public", "kube-node-lease"
    );

    public record K8sArtifact(
            String operation,
            String kind,
            String namespace,
            String name,
            String manifestYaml,
            String expectedResourceVersion
    ) {}

    private final KubernetesClusterPort cluster;
    private final Set<String> toolNames;
    private final Set<String> protectedNamespaces;

    public KubernetesDryRunDriver(KubernetesClusterPort cluster) {
        this(cluster, Set.of(DEFAULT_TOOL_NAME), DEFAULT_PROTECTED_NAMESPACES);
    }

    public KubernetesDryRunDriver(
            KubernetesClusterPort cluster,
            Set<String> toolNames,
            Set<String> protectedNamespaces
    ) {
        this.cluster = Objects.requireNonNull(cluster, "cluster");
        this.toolNames = toolNames != null ? Set.copyOf(toolNames) : Set.of(DEFAULT_TOOL_NAME);
        this.protectedNamespaces = protectedNamespaces != null
                ? Set.copyOf(protectedNamespaces)
                : DEFAULT_PROTECTED_NAMESPACES;
    }

    @Override
    @NotNull
    public String getDriverId() {
        return "k8s-dry-run";
    }

    @Override
    public boolean supports(@NotNull String toolName, @NotNull Map<String, ?> args) {
        return toolNames.contains(toolName);
    }

    @Override
    @Nullable
    public Object rehearse(
            @NotNull String toolName,
            @NotNull Map<String, ?> args,
            @NotNull ExecutionContext context,
            @NotNull Continuation<? super DriverOutcome<? extends K8sArtifact>> continuation
    ) {
        String operation = stringArg(args, "operation", "apply").toLowerCase();
        String kind = stringArg(args, "kind", "Deployment");
        String namespace = stringArg(args, "namespace", "default");
        String name = stringArg(args, "name", "");
        String manifestYaml = stringArg(args, "manifestYaml", "");

        if ("delete".equals(operation) && (protectedNamespaces.contains(namespace) || "Namespace".equalsIgnoreCase(kind) && protectedNamespaces.contains(name))) {
            String reason = "Deletion targeting protected Kubernetes namespace '" + namespace + "' is HARD_BLOCKED.";
            return new DriverOutcome.HardBlocked(
                    new BlastRadius(
                            BlastSeverity.CRITICAL,
                            reason,
                            new BlastRadiusMetrics(0, 0, 0, 0, 0, 0, null, null),
                            List.of("CRITICAL: " + reason)
                    ),
                    List.of(),
                    true
            );
        }

        Optional<KubernetesClusterPort.K8sResourceSnapshot> current = cluster.getResource(kind, namespace, name);
        String expectedRv = current.map(KubernetesClusterPort.K8sResourceSnapshot::resourceVersion)
                .orElse("absent");
        String target = "k8s:" + namespace + "/" + kind + "/" + name;

        String dryRunOutput;
        List<String> warnings = new ArrayList<>();
        if ("delete".equals(operation)) {
            if (current.isEmpty()) {
                return new DriverOutcome.Bypass("Resource '" + target + "' does not exist.");
            }
            dryRunOutput = cluster.delete(kind, namespace, name, true);
            warnings.add("WARNING: Deletes live Kubernetes resource '" + target + "'.");
        } else {
            dryRunOutput = cluster.apply(namespace, manifestYaml, true);
            if (manifestYaml.contains("privileged: true")) {
                warnings.add("CRITICAL: Manifest enables privileged container securityContext.");
            }
        }

        String preview = "=== BEFORE (resourceVersion=" + expectedRv + ") ===\n"
                + current.map(KubernetesClusterPort.K8sResourceSnapshot::yaml).orElse("<absent>")
                + "\n=== DRY-RUN RESULT ===\n" + dryRunOutput;

        boolean isDelete = "delete".equals(operation);
        boolean isCreate = current.isEmpty() && !isDelete;
        ChangeType changeType = isDelete ? ChangeType.DELETE : (isCreate ? ChangeType.CREATE : ChangeType.MODIFY);
        BlastSeverity severity = isDelete || !warnings.isEmpty() ? BlastSeverity.HIGH : BlastSeverity.MEDIUM;

        BlastRadius blastRadius = new BlastRadius(
                severity,
                "Kubernetes " + operation + " on '" + target + "' validated with dryRun=All (resourceVersion=" + expectedRv + ").",
                new BlastRadiusMetrics(isCreate ? 1 : 0, (!isCreate && !isDelete) ? 1 : 0, isDelete ? 1 : 0, 0, 0, 0, null, null),
                warnings
        );

        K8sArtifact artifact = new K8sArtifact(operation, kind, namespace, name, manifestYaml, expectedRv);
        return new DriverOutcome.Staged<>(
                PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN,
                blastRadius,
                List.of(new FileDiffPreview(target, changeType, "rv:" + expectedRv, preview)),
                List.of(new PreStateEntry(target, "rv:" + expectedRv)),
                artifact
        );
    }

    @Override
    @Nullable
    public Object verifyPreState(
            @NotNull K8sArtifact artifact,
            @NotNull Continuation<? super kotlin.Unit> continuation
    ) {
        String currentRv = cluster.getResource(artifact.kind(), artifact.namespace(), artifact.name())
                .map(KubernetesClusterPort.K8sResourceSnapshot::resourceVersion)
                .orElse("absent");
        if (!Objects.equals(currentRv, artifact.expectedResourceVersion())) {
            throw new DryCommitException(
                    DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT,
                    "Kubernetes resource '" + artifact.namespace() + "/" + artifact.kind() + "/" + artifact.name()
                            + "' changed concurrently. Expected resourceVersion=" + artifact.expectedResourceVersion()
                            + ", found " + currentRv + ".",
                    Map.of(
                            "expectedResourceVersion", artifact.expectedResourceVersion(),
                            "actualResourceVersion", currentRv
                    ),
                    null
            );
        }
        return kotlin.Unit.INSTANCE;
    }

    @Override
    @Nullable
    public Object commit(
            @NotNull K8sArtifact artifact,
            @NotNull Continuation<? super String> continuation
    ) {
        String currentRv = cluster.getResource(artifact.kind(), artifact.namespace(), artifact.name())
                .map(KubernetesClusterPort.K8sResourceSnapshot::resourceVersion)
                .orElse("absent");
        if (!Objects.equals(currentRv, artifact.expectedResourceVersion())) {
            throw new DryCommitException(
                    DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT,
                    "Kubernetes resource '" + artifact.namespace() + "/" + artifact.kind() + "/" + artifact.name()
                            + "' changed concurrently. Expected resourceVersion=" + artifact.expectedResourceVersion()
                            + ", found " + currentRv + ".",
                    Map.of(
                            "expectedResourceVersion", artifact.expectedResourceVersion(),
                            "actualResourceVersion", currentRv
                    ),
                    null
            );
        }

        if ("delete".equals(artifact.operation())) {
            return cluster.delete(artifact.kind(), artifact.namespace(), artifact.name(), false);
        }
        return cluster.apply(artifact.namespace(), artifact.manifestYaml(), false);
    }

    @Override
    public void discard(@NotNull K8sArtifact artifact) {
        // Server-side dry-run leaves no cluster state behind.
    }

    private static String stringArg(Map<String, ?> args, String key, String fallback) {
        Object val = args.get(key);
        return val instanceof String s && !s.isBlank() ? s : fallback;
    }
}
