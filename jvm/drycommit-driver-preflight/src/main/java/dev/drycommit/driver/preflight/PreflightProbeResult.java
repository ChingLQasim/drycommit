package dev.drycommit.driver.preflight;

import dev.drycommit.core.BlastRadius;
import dev.drycommit.core.FileDiffPreview;
import dev.drycommit.core.PolicyVerdict;
import dev.drycommit.core.PreStateEntry;

import java.util.List;

/**
 * Outcome returned by a declarative read-before-write preflight probe.
 */
public sealed interface PreflightProbeResult<S>
        permits PreflightProbeResult.Bypass,
        PreflightProbeResult.HardBlocked,
        PreflightProbeResult.Captured {

    record Bypass<S>(String reason) implements PreflightProbeResult<S> {}

    record HardBlocked<S>(BlastRadius blastRadius, List<FileDiffPreview> diffs, boolean countsAsStrike)
            implements PreflightProbeResult<S> {
        public HardBlocked(BlastRadius blastRadius, List<FileDiffPreview> diffs) {
            this(blastRadius, diffs, true);
        }
    }

    record Captured<S>(
            S snapshot,
            List<PreStateEntry> preStateFingerprints,
            BlastRadius blastRadius,
            List<FileDiffPreview> diffs,
            PolicyVerdict suggestedVerdict
    ) implements PreflightProbeResult<S> {}
}
