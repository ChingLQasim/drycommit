package dev.drycommit.driver.preflight;

import dev.drycommit.core.BlastRadius;
import dev.drycommit.core.BlastRadiusMetrics;
import dev.drycommit.core.BlastSeverity;
import dev.drycommit.core.CanonicalJson;
import dev.drycommit.core.ChangeType;
import dev.drycommit.core.DryCommitErrorCode;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.ExecutionContext;
import dev.drycommit.core.FileDiffPreview;
import dev.drycommit.core.PolicyVerdict;
import dev.drycommit.core.PreStateEntry;
import dev.drycommit.core.PreStateMerkle;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Function;

/**
 * Built-in HTTP microservice preflight spec using read-only GET/HEAD probing and ETag/If-Match CAS commits.
 */
public final class HttpEtagPreflightSpec implements PreflightOperationSpec<HttpEtagPreflightSpec.HttpSnapshot> {

    public record HttpSnapshot(
            URI uri,
            String method,
            String preStateFingerprint,
            String etagHeader,
            String beforeBody,
            String requestBody,
            String contentType
    ) {}

    private final String toolName;
    private final String method;
    private final Function<Map<String, Object>, URI> uriResolver;
    private final Function<Map<String, Object>, String> bodyResolver;
    private final String contentType;
    private final PolicyVerdict defaultVerdict;
    private final HttpClient httpClient;
    private final Duration timeout;

    public HttpEtagPreflightSpec(
            String toolName,
            String method,
            Function<Map<String, Object>, URI> uriResolver,
            Function<Map<String, Object>, String> bodyResolver,
            String contentType,
            PolicyVerdict defaultVerdict,
            HttpClient httpClient,
            Duration timeout
    ) {
        this.toolName = Objects.requireNonNull(toolName, "toolName");
        this.method = Objects.requireNonNull(method, "method").toUpperCase();
        this.uriResolver = Objects.requireNonNull(uriResolver, "uriResolver");
        this.bodyResolver = Objects.requireNonNull(bodyResolver, "bodyResolver");
        this.contentType = contentType != null ? contentType : "application/json";
        this.defaultVerdict = defaultVerdict != null ? defaultVerdict : PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN;
        this.httpClient = httpClient != null ? httpClient : HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .build();
        this.timeout = timeout != null ? timeout : Duration.ofSeconds(10);
    }

    @Override
    public String toolName() {
        return toolName;
    }

    @Override
    public PreflightProbeResult<HttpSnapshot> probe(Map<String, Object> args, ExecutionContext context) {
        URI targetUri = uriResolver.apply(args);
        HttpResponse<String> getRes = sendGet(targetUri);

        if (getRes.statusCode() == 404 && "DELETE".equals(method)) {
            return new PreflightProbeResult.Bypass<>("Target resource already absent (HTTP 404).");
        }
        if (getRes.statusCode() >= 400 && getRes.statusCode() != 404) {
            return new PreflightProbeResult.HardBlocked<>(
                    new BlastRadius(
                            BlastSeverity.HIGH,
                            "Preflight GET to " + targetUri + " failed with HTTP " + getRes.statusCode() + ".",
                            new BlastRadiusMetrics(0, 0, 0, 0, 0, 0, null, null),
                            List.of("CRITICAL: Remote preflight check returned HTTP " + getRes.statusCode() + ".")
                    ),
                    List.of(),
                    false
            );
        }

        String beforeBody = getRes.statusCode() == 404 ? null : getRes.body();
        String etag = getRes.headers().firstValue("ETag").orElse(null);
        String fingerprint = computeFingerprint(getRes.statusCode(), etag, beforeBody);
        String nextBody = "DELETE".equals(method) ? "" : bodyResolver.apply(args);

        boolean isDelete = "DELETE".equals(method);
        boolean isCreate = beforeBody == null && !isDelete;
        ChangeType changeType = isDelete ? ChangeType.DELETE : (isCreate ? ChangeType.CREATE : ChangeType.MODIFY);
        BlastSeverity severity = isDelete ? BlastSeverity.HIGH : BlastSeverity.MEDIUM;

        String preview = isDelete
                ? "DELETE " + targetUri + "\n--- before ---\n" + truncate(beforeBody, 800)
                : method + " " + targetUri
                + "\n--- before ---\n" + truncate(beforeBody == null ? "<absent>" : beforeBody, 600)
                + "\n--- after ---\n" + truncate(nextBody, 600);

        BlastRadius blastRadius = new BlastRadius(
                severity,
                "HTTP " + method + " " + targetUri + " rehearsed via read-only GET (fingerprint: " + fingerprint + ").",
                new BlastRadiusMetrics(isCreate ? 1 : 0, (!isCreate && !isDelete) ? 1 : 0, isDelete ? 1 : 0, 0, 0, 0, null, null),
                isDelete ? List.of("WARNING: Deletes remote resource at " + targetUri + ".") : List.of()
        );

        FileDiffPreview diff = new FileDiffPreview(targetUri.toString(), changeType, fingerprint, preview);
        HttpSnapshot snapshot = new HttpSnapshot(targetUri, method, fingerprint, etag, beforeBody, nextBody, contentType);

        return new PreflightProbeResult.Captured<>(
                snapshot,
                List.of(new PreStateEntry(targetUri.toString(), fingerprint)),
                blastRadius,
                List.of(diff),
                defaultVerdict
        );
    }

    @Override
    public void verifyPreState(HttpSnapshot snapshot) {
        HttpResponse<String> getRes = sendGet(snapshot.uri());
        String currentEtag = getRes.headers().firstValue("ETag").orElse(null);
        String currentFp = computeFingerprint(
                getRes.statusCode(),
                currentEtag,
                getRes.statusCode() == 404 ? null : getRes.body()
        );
        if (!Objects.equals(currentFp, snapshot.preStateFingerprint())) {
            throw new DryCommitException(
                    DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT,
                    "Remote resource '" + snapshot.uri() + "' changed concurrently. Expected "
                            + snapshot.preStateFingerprint() + ", found " + currentFp + ".",
                    Map.of(
                            "uri", snapshot.uri().toString(),
                            "expected", snapshot.preStateFingerprint(),
                            "actual", currentFp
                    ),
                    null
            );
        }
    }

    @Override
    public String commit(Map<String, Object> args, HttpSnapshot snapshot) {
        HttpRequest.Builder req = HttpRequest.newBuilder(snapshot.uri())
                .timeout(timeout)
                .header("Content-Type", snapshot.contentType());

        if (snapshot.etagHeader() != null && !snapshot.etagHeader().isBlank()) {
            req.header("If-Match", snapshot.etagHeader());
        }

        if ("DELETE".equals(snapshot.method())) {
            req.DELETE();
        } else {
            req.method(snapshot.method(), HttpRequest.BodyPublishers.ofString(snapshot.requestBody()));
        }

        HttpResponse<String> response;
        try {
            response = httpClient.send(req.build(), HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new RuntimeException("Interrupted during HTTP commit to " + snapshot.uri(), ex);
        } catch (IOException ex) {
            throw new RuntimeException("HTTP commit failed for " + snapshot.uri() + ": " + ex.getMessage(), ex);
        }

        if (response.statusCode() == 412 || response.statusCode() == 409) {
            throw new DryCommitException(
                    DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT,
                    "Optimistic concurrency rejected HTTP " + snapshot.method() + " " + snapshot.uri()
                            + " with HTTP " + response.statusCode() + ".",
                    Map.of("uri", snapshot.uri().toString(), "status", response.statusCode()),
                    null
            );
        }
        if (response.statusCode() >= 400) {
            throw new RuntimeException("HTTP " + snapshot.method() + " " + snapshot.uri()
                    + " failed with status " + response.statusCode() + ": " + truncate(response.body(), 300));
        }

        return CanonicalJson.stringify(Map.of(
                "status", response.statusCode(),
                "uri", snapshot.uri().toString(),
                "method", snapshot.method(),
                "body", truncate(response.body(), 500)
        ));
    }

    private HttpResponse<String> sendGet(URI uri) {
        HttpRequest req = HttpRequest.newBuilder(uri)
                .timeout(timeout)
                .GET()
                .build();
        try {
            return httpClient.send(req, HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new RuntimeException("Interrupted during preflight GET to " + uri, ex);
        } catch (IOException ex) {
            throw new RuntimeException("Preflight GET failed for " + uri + ": " + ex.getMessage(), ex);
        }
    }

    private static String computeFingerprint(int status, String etag, String body) {
        if (status == 404) {
            return "absent";
        }
        if (etag != null && !etag.isBlank()) {
            return "etag:" + etag.trim();
        }
        return PreStateMerkle.formatSha256Fingerprint(body == null ? "" : body);
    }

    private static String truncate(String text, int max) {
        if (text == null) return "";
        return text.length() <= max ? text : text.substring(0, max) + "...";
    }
}
