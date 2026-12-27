package dev.drycommit.spring;

import org.springframework.boot.context.properties.ConfigurationProperties;

import java.time.Duration;

/**
 * Configuration properties bound under `drycommit.*`.
 */
@ConfigurationProperties(prefix = "drycommit")
public class DryCommitProperties {

    private boolean enabled = true;
    private Duration ttl = Duration.ofMinutes(5);
    private int maxRehearsalAttempts = 3;
    private int maxAutoDeletedEntities = 0;
    private int maxAutoModifiedEntities = 10;

    public boolean isEnabled() {
        return enabled;
    }

    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
    }

    public Duration getTtl() {
        return ttl;
    }

    public void setTtl(Duration ttl) {
        this.ttl = ttl;
    }

    public int getMaxRehearsalAttempts() {
        return maxRehearsalAttempts;
    }

    public void setMaxRehearsalAttempts(int maxRehearsalAttempts) {
        this.maxRehearsalAttempts = maxRehearsalAttempts;
    }

    public int getMaxAutoDeletedEntities() {
        return maxAutoDeletedEntities;
    }

    public void setMaxAutoDeletedEntities(int maxAutoDeletedEntities) {
        this.maxAutoDeletedEntities = maxAutoDeletedEntities;
    }

    public int getMaxAutoModifiedEntities() {
        return maxAutoModifiedEntities;
    }

    public void setMaxAutoModifiedEntities(int maxAutoModifiedEntities) {
        this.maxAutoModifiedEntities = maxAutoModifiedEntities;
    }
}
