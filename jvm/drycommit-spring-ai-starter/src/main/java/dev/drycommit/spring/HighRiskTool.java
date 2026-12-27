package dev.drycommit.spring;

import dev.drycommit.core.BlastSeverity;
import dev.drycommit.core.PolicyVerdict;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Marks a tool method or component as high-risk so DryCommit wraps it in two-phase rehearsal
 * without altering or duplicating its original tool schema.
 */
@Target({ElementType.METHOD, ElementType.TYPE})
@Retention(RetentionPolicy.RUNTIME)
public @interface HighRiskTool {

    String toolName() default "";

    PolicyVerdict defaultVerdict() default PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN;

    BlastSeverity severity() default BlastSeverity.HIGH;

    String summaryTemplate() default "";
}
