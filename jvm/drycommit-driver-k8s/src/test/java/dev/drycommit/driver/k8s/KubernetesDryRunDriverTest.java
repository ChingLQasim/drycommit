package dev.drycommit.driver.k8s;

import dev.drycommit.core.CommitStagedPlanInput;
import dev.drycommit.core.CountersignDecision;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.DryCommitErrorCode;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.EngineExecutionResult;
import dev.drycommit.core.ExecutionContext;
import dev.drycommit.core.HumanCountersignBroker;
import dev.drycommit.core.PolicyVerdict;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;

class KubernetesDryRunDriverTest {

    @Test
    void blocksProtectedNamespaceDeletion() {
        var fakeCluster = new KubernetesClusterPort() {
            @Override
            public Optional<K8sResourceSnapshot> getResource(String kind, String namespace, String name) {
                return Optional.empty();
            }

            @Override
            public String apply(String namespace, String manifestYaml, boolean dryRun) {
                return manifestYaml;
            }

            @Override
            public String delete(String kind, String namespace, String name, boolean dryRun) {
                fail("Protected namespace deletion must never invoke cluster port");
                return "";
            }
        };

        try (var engine = new DryCommitEngine(List.of(new KubernetesDryRunDriver(fakeCluster)))) {
            var res = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "k8s_mutate",
                    Map.of("operation", "delete", "kind", "Deployment", "namespace", "kube-system", "name", "coredns"),
                    new ExecutionContext("sess-k8s-1")
            )).getReceipt();

            assertEquals(PolicyVerdict.HARD_BLOCKED, res.getPolicyVerdict());
            assertNull(res.getPlanToken());
        }
    }

    @Test
    void detectsResourceVersionDriftAndCommitsCleanlyWhenUnchanged() {
        var rv = new AtomicReference<>("100");
        var liveYaml = new AtomicReference<>("replicas: 2");
        var liveApplies = new AtomicInteger(0);

        var fakeCluster = new KubernetesClusterPort() {
            @Override
            public Optional<K8sResourceSnapshot> getResource(String kind, String namespace, String name) {
                return Optional.of(new K8sResourceSnapshot(kind, namespace, name, rv.get(), liveYaml.get()));
            }

            @Override
            public String apply(String namespace, String manifestYaml, boolean dryRun) {
                if (!dryRun) {
                    liveApplies.incrementAndGet();
                    liveYaml.set(manifestYaml);
                    rv.set("101");
                }
                return manifestYaml;
            }

            @Override
            public String delete(String kind, String namespace, String name, boolean dryRun) {
                return "deleted";
            }
        };

        var approveBroker = HumanCountersignBroker.blocking((record, justification, context) ->
                CountersignDecision.Approved.INSTANCE);
        try (var unattendedEngine = new DryCommitEngine(List.of(new KubernetesDryRunDriver(fakeCluster)))) {
            var ctx = new ExecutionContext("sess-k8s-unattended");
            var plan = ((EngineExecutionResult.Rehearsed) unattendedEngine.executeOrRehearseBlocking(
                    "k8s_mutate",
                    Map.of("operation", "apply", "kind", "Deployment", "namespace", "prod", "name", "api", "manifestYaml", "replicas: 5"),
                    ctx
            )).getReceipt();
            var rejected = assertThrows(DryCommitException.class, () -> unattendedEngine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(plan.getPlanToken(), "Attempt unattended commit."),
                    ctx
            ));
            assertEquals(DryCommitErrorCode.DC_ERR_HUMAN_REJECTED, rejected.getCode());
            assertEquals(0, liveApplies.get());
        }

        try (var engine = new DryCommitEngine(
                List.of(new KubernetesDryRunDriver(fakeCluster)),
                new dev.drycommit.core.BlastRadiusPolicy(),
                approveBroker
        )) {
            var ctx = new ExecutionContext("sess-k8s-2");
            var plan1 = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "k8s_mutate",
                    Map.of("operation", "apply", "kind", "Deployment", "namespace", "prod", "name", "api", "manifestYaml", "replicas: 5"),
                    ctx
            )).getReceipt();

            assertEquals(PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN, plan1.getPolicyVerdict());
            assertEquals("rv:100", plan1.getDiffs().get(0).getPreStateFingerprint());
            assertEquals(0, liveApplies.get());

            // Simulate concurrent controller update bumping resourceVersion.
            rv.set("105");
            var ex = assertThrows(DryCommitException.class, () -> engine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(plan1.getPlanToken(), "Scale api to 5 replicas."),
                    ctx
            ));
            assertEquals(DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT, ex.getCode());
            assertEquals(0, liveApplies.get());

            // Rehearse against latest rv=105 and commit cleanly.
            var plan2 = ((EngineExecutionResult.Rehearsed) engine.executeOrRehearseBlocking(
                    "k8s_mutate",
                    Map.of("operation", "apply", "kind", "Deployment", "namespace", "prod", "name", "api", "manifestYaml", "replicas: 5"),
                    ctx
            )).getReceipt();
            var commit = engine.commitStagedPlanBlocking(
                    new CommitStagedPlanInput(plan2.getPlanToken(), "Re-verified against rv=105."),
                    ctx
            );
            assertEquals("COMMITTED", commit.getStatus());
            assertEquals(1, liveApplies.get());
            assertEquals("replicas: 5", liveYaml.get());
        }
    }
}
