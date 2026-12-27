package dev.drycommit.spring;

import dev.drycommit.core.BlastRadiusPolicy;
import dev.drycommit.core.BlastSeverity;
import dev.drycommit.core.DryCommitEngine;
import dev.drycommit.core.HumanCountersignBroker;
import dev.drycommit.core.RehearsalDriver;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;

import java.util.List;

/**
 * Spring Boot auto-configuration wiring DryCommitEngine and the single commit_staged_plan callback.
 */
@AutoConfiguration
@EnableConfigurationProperties(DryCommitProperties.class)
@ConditionalOnProperty(prefix = "drycommit", name = "enabled", havingValue = "true", matchIfMissing = true)
public class DryCommitAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public BlastRadiusPolicy dryCommitBlastRadiusPolicy(DryCommitProperties props) {
        return new BlastRadiusPolicy(
                props.getTtl(),
                props.getMaxRehearsalAttempts(),
                props.getMaxAutoDeletedEntities(),
                props.getMaxAutoModifiedEntities(),
                BlastSeverity.HIGH,
                List.of(),
                List.of()
        );
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnMissingBean
    public DryCommitEngine dryCommitEngine(
            ObjectProvider<List<RehearsalDriver<?>>> driversProvider,
            BlastRadiusPolicy policy,
            ObjectProvider<HumanCountersignBroker> brokerProvider
    ) {
        List<RehearsalDriver<?>> drivers = driversProvider.getIfAvailable(List::of);
        return new DryCommitEngine(drivers, policy, brokerProvider.getIfAvailable());
    }

    @Bean
    @ConditionalOnMissingBean
    public CommitStagedPlanSpringAiToolCallback commitStagedPlanSpringAiToolCallback(DryCommitEngine engine) {
        return new CommitStagedPlanSpringAiToolCallback(engine);
    }
}
