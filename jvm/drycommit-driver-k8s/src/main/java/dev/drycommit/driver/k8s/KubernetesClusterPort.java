package dev.drycommit.driver.k8s;

import java.util.Optional;

/**
 * Port abstracting Kubernetes API interactions for deterministic testing and Fabric8 integration.
 */
public interface KubernetesClusterPort {

    record K8sResourceSnapshot(
            String kind,
            String namespace,
            String name,
            String resourceVersion,
            String yaml
    ) {}

    Optional<K8sResourceSnapshot> getResource(String kind, String namespace, String name);

    String apply(String namespace, String manifestYaml, boolean dryRun);

    String delete(String kind, String namespace, String name, boolean dryRun);
}
