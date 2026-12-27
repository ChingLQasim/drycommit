package dev.drycommit.driver.k8s;

import io.fabric8.kubernetes.api.model.HasMetadata;
import io.fabric8.kubernetes.client.KubernetesClient;
import io.fabric8.kubernetes.client.dsl.base.ResourceDefinitionContext;
import io.fabric8.kubernetes.client.utils.Serialization;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Objects;
import java.util.Optional;

/**
 * Production Fabric8 adapter implementing server-side dry-run and live resourceVersion lookups.
 */
public final class Fabric8KubernetesClusterAdapter implements KubernetesClusterPort {

    private final KubernetesClient client;

    public Fabric8KubernetesClusterAdapter(KubernetesClient client) {
        this.client = Objects.requireNonNull(client, "client");
    }

    @Override
    public Optional<K8sResourceSnapshot> getResource(String kind, String namespace, String name) {
        var rdc = contextForKind(kind);
        var loaded = client.genericKubernetesResources(rdc)
                .inNamespace(namespace)
                .withName(name)
                .get();
        if (loaded == null) {
            return Optional.empty();
        }
        String rv = loaded.getMetadata() != null ? loaded.getMetadata().getResourceVersion() : "0";
        return Optional.of(new K8sResourceSnapshot(
                loaded.getKind(),
                namespace,
                name,
                rv,
                Serialization.asYaml(loaded)
        ));
    }

    @Override
    public String apply(String namespace, String manifestYaml, boolean dryRun) {
        try (var stream = new ByteArrayInputStream(manifestYaml.getBytes(StandardCharsets.UTF_8))) {
            var resource = client.load(stream).inNamespace(namespace);
            if (dryRun) {
                var items = resource.dryRun().serverSideApply();
                return items.isEmpty() ? manifestYaml : Serialization.asYaml(items.get(0));
            }
            var items = resource.serverSideApply();
            return items.isEmpty() ? manifestYaml : Serialization.asYaml(items.get(0));
        } catch (Exception ex) {
            throw new RuntimeException("Kubernetes apply (dryRun=" + dryRun + ") failed: " + ex.getMessage(), ex);
        }
    }

    @Override
    public String delete(String kind, String namespace, String name, boolean dryRun) {
        var rdc = contextForKind(kind);
        var target = client.genericKubernetesResources(rdc).inNamespace(namespace).withName(name);
        if (dryRun) {
            HasMetadata existing = target.get();
            if (existing == null) {
                return "Resource already absent: " + kind + "/" + name;
            }
            target.dryRun().delete();
            return "Dry-run delete validated for " + kind + "/" + name + " in namespace " + namespace;
        }
        target.delete();
        return "Deleted " + kind + "/" + name + " in namespace " + namespace;
    }

    private static ResourceDefinitionContext contextForKind(String kind) {
        String lower = kind.toLowerCase();
        String group = switch (lower) {
            case "deployment", "statefulset", "daemonset", "replicaset" -> "apps";
            case "ingress" -> "networking.k8s.io";
            case "cronjob", "job" -> "batch";
            default -> "";
        };
        return new ResourceDefinitionContext.Builder()
                .withGroup(group)
                .withVersion("v1")
                .withKind(kind)
                .withPlural(lower.endsWith("s") ? lower : lower + "s")
                .withNamespaced(!"namespace".equals(lower))
                .build();
    }
}
