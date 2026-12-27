package dev.drycommit.driver.jdbc;

import dev.drycommit.core.BlastRadius;
import dev.drycommit.core.BlastRadiusMetrics;
import dev.drycommit.core.BlastSeverity;
import dev.drycommit.core.CanonicalJson;
import dev.drycommit.core.ChangeType;
import dev.drycommit.core.DriverOutcome;
import dev.drycommit.core.DryCommitErrorCode;
import dev.drycommit.core.DryCommitException;
import dev.drycommit.core.ExecutionContext;
import dev.drycommit.core.FileDiffPreview;
import dev.drycommit.core.PolicyVerdict;
import dev.drycommit.core.PreStateEntry;
import dev.drycommit.core.PreStateMerkle;
import dev.drycommit.core.RehearsalDriver;
import kotlin.coroutines.Continuation;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Savepoint;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Millisecond JDBC Savepoint rehearsal driver with zero long-held locks and optimistic CAS commit.
 * Captures Before/After row images inside a short-lived Savepoint, rolls back immediately,
 * and re-verifies row fingerprints before applying the sealed SQL on commit.
 */
public final class JdbcSavepointDriver implements RehearsalDriver<JdbcSavepointDriver.JdbcArtifact> {

    public static final String DEFAULT_TOOL_NAME = "jdbc_execute";

    public record JdbcArtifact(
            SqlAstAnalyzer.StatementKind kind,
            String sql,
            List<Object> params,
            String tableName,
            String whereClauseSql,
            List<String> pkColumns,
            Map<String, String> beforeRowFingerprints,
            int rehearsedAffectedRows,
            int whereParamStartIndex,
            int whereParamCount
    ) {}

    private final DataSource dataSource;
    private final Set<String> toolNames;
    private final Set<String> protectedTables;
    private final int maxRehearsalRows;
    private final int autoCommitMaxRows;

    public JdbcSavepointDriver(DataSource dataSource) {
        this(dataSource, Set.of(DEFAULT_TOOL_NAME), Set.of(), 500, 10);
    }

    public JdbcSavepointDriver(
            DataSource dataSource,
            Set<String> toolNames,
            Set<String> protectedTables,
            int maxRehearsalRows,
            int autoCommitMaxRows
    ) {
        this.dataSource = Objects.requireNonNull(dataSource, "dataSource");
        this.toolNames = toolNames != null ? Set.copyOf(toolNames) : Set.of(DEFAULT_TOOL_NAME);
        this.protectedTables = protectedTables != null
                ? protectedTables.stream().map(s -> s.toLowerCase(Locale.ROOT)).collect(Collectors.toUnmodifiableSet())
                : Set.of();
        this.maxRehearsalRows = maxRehearsalRows;
        this.autoCommitMaxRows = autoCommitMaxRows;
    }

    @Override
    @NotNull
    public String getDriverId() {
        return "jdbc-savepoint";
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
            @NotNull Continuation<? super DriverOutcome<? extends JdbcArtifact>> continuation
    ) {
        Object rawSql = args.get("sql");
        if (!(rawSql instanceof String sql) || sql.isBlank()) {
            return new DriverOutcome.Bypass("No SQL argument provided.");
        }

        List<Object> params = extractParams(args.get("params"));
        SqlAstAnalyzer.SqlAnalysis analysis = SqlAstAnalyzer.analyze(sql);

        if (analysis.kind() == SqlAstAnalyzer.StatementKind.SELECT) {
            return new DriverOutcome.Bypass("Read-only SELECT query bypasses rehearsal.");
        }
        if (analysis.isBlocked()) {
            return new DriverOutcome.HardBlocked(
                    new BlastRadius(
                            BlastSeverity.CRITICAL,
                            analysis.reason(),
                            new BlastRadiusMetrics(0, 0, 0, 0, 0, 0, null, null),
                            List.of("CRITICAL: " + analysis.reason())
                    ),
                    List.of(),
                    true
            );
        }

        int wherePlaceholderCount = analysis.whereClauseSql() != null
                ? countQuestionMarks(analysis.whereClauseSql())
                : 0;
        int totalPlaceholderCount = countQuestionMarks(sql);
        int whereParamStart = Math.max(0, totalPlaceholderCount - wherePlaceholderCount);
        List<Object> whereParams = (wherePlaceholderCount > 0 && whereParamStart + wherePlaceholderCount <= params.size())
                ? params.subList(whereParamStart, whereParamStart + wherePlaceholderCount)
                : List.of();

        try (Connection conn = dataSource.getConnection()) {
            boolean originalAutoCommit = conn.getAutoCommit();
            conn.setAutoCommit(false);
            Savepoint sp = conn.setSavepoint("drycommit_sp");
            try {
                List<String> pkCols = resolvePrimaryKeys(conn, analysis.tableName());
                Map<String, Map<String, Object>> beforeRows = new LinkedHashMap<>();
                Map<String, String> beforeFingerprints = new LinkedHashMap<>();

                if (analysis.kind() == SqlAstAnalyzer.StatementKind.UPDATE
                        || analysis.kind() == SqlAstAnalyzer.StatementKind.DELETE) {
                    beforeRows = fetchRows(
                            conn,
                            "SELECT * FROM " + analysis.tableName() + " WHERE " + analysis.whereClauseSql(),
                            whereParams,
                            pkCols,
                            maxRehearsalRows + 1
                    );
                    if (beforeRows.size() > maxRehearsalRows) {
                        return new DriverOutcome.HardBlocked(
                                new BlastRadius(
                                        BlastSeverity.CRITICAL,
                                        "Query matches more than maxRehearsalRows (" + maxRehearsalRows + ") in '"
                                                + analysis.tableName() + "'. Narrow the WHERE predicate.",
                                        new BlastRadiusMetrics(0, 0, 0, 0, 0, 0, null, null),
                                        List.of("CRITICAL: Exceeded maxRehearsalRows=" + maxRehearsalRows + ".")
                                ),
                                List.of(),
                                false
                        );
                    }
                    for (Map.Entry<String, Map<String, Object>> e : beforeRows.entrySet()) {
                        beforeFingerprints.put(e.getKey(), hashRow(e.getValue()));
                    }
                }

                int affectedRows;
                try (PreparedStatement ps = conn.prepareStatement(sql)) {
                    bindParams(ps, params);
                    affectedRows = ps.executeUpdate();
                }

                List<FileDiffPreview> diffs = new ArrayList<>();
                List<PreStateEntry> preStateEntries = new ArrayList<>();
                List<String> warnings = new ArrayList<>();

                if (analysis.kind() == SqlAstAnalyzer.StatementKind.DELETE) {
                    for (Map.Entry<String, Map<String, Object>> entry : beforeRows.entrySet()) {
                        String target = analysis.tableName() + "[" + entry.getKey() + "]";
                        String fp = beforeFingerprints.get(entry.getKey());
                        preStateEntries.add(new PreStateEntry(target, fp));
                        diffs.add(new FileDiffPreview(
                                target,
                                ChangeType.DELETE,
                                fp,
                                "DELETE " + CanonicalJson.stringify(entry.getValue())
                        ));
                    }
                } else if (analysis.kind() == SqlAstAnalyzer.StatementKind.UPDATE) {
                    Map<String, Map<String, Object>> afterRows = fetchRows(
                            conn,
                            "SELECT * FROM " + analysis.tableName() + " WHERE " + analysis.whereClauseSql(),
                            whereParams,
                            pkCols,
                            maxRehearsalRows + 1
                    );
                    for (Map.Entry<String, Map<String, Object>> entry : beforeRows.entrySet()) {
                        String pk = entry.getKey();
                        String target = analysis.tableName() + "[" + pk + "]";
                        String fp = beforeFingerprints.get(pk);
                        Map<String, Object> before = entry.getValue();
                        Map<String, Object> after = afterRows.get(pk);
                        String preview = formatRowDiff(before, after);
                        preStateEntries.add(new PreStateEntry(target, fp));
                        diffs.add(new FileDiffPreview(target, ChangeType.MODIFY, fp, preview));
                    }
                } else {
                    String target = analysis.tableName() + ":insert";
                    preStateEntries.add(new PreStateEntry(target, dev.drycommit.core.ProtocolKt.ABSENT_FINGERPRINT));
                    diffs.add(new FileDiffPreview(
                            target,
                            ChangeType.CREATE,
                            dev.drycommit.core.ProtocolKt.ABSENT_FINGERPRINT,
                            "INSERT (" + affectedRows + " row(s)): " + sql
                    ));
                }

                boolean isProtected = analysis.tableName() != null
                        && protectedTables.contains(stripQuotes(analysis.tableName()).toLowerCase(Locale.ROOT));
                if (isProtected) {
                    warnings.add("WARNING: Targets protected table '" + analysis.tableName() + "'.");
                }
                if (analysis.kind() == SqlAstAnalyzer.StatementKind.DELETE && affectedRows > 0) {
                    warnings.add("WARNING: Permanently deletes " + affectedRows + " row(s) from '"
                            + analysis.tableName() + "'.");
                }

                PolicyVerdict verdict = PolicyVerdict.SELF_COMMITTABLE;
                BlastSeverity severity = BlastSeverity.LOW;
                if (affectedRows > autoCommitMaxRows || isProtected) {
                    verdict = PolicyVerdict.NEEDS_HUMAN_COUNTERSIGN;
                    severity = affectedRows > autoCommitMaxRows ? BlastSeverity.HIGH : BlastSeverity.MEDIUM;
                } else if (analysis.kind() == SqlAstAnalyzer.StatementKind.DELETE && affectedRows > 0) {
                    severity = BlastSeverity.MEDIUM;
                }

                String summary = analysis.kind().name() + " on '" + analysis.tableName()
                        + "' rehearsed inside savepoint and rolled back; affects " + affectedRows + " row(s).";

                BlastRadius blastRadius = new BlastRadius(
                        severity,
                        summary,
                        new BlastRadiusMetrics(
                                analysis.kind() == SqlAstAnalyzer.StatementKind.INSERT ? affectedRows : 0,
                                analysis.kind() == SqlAstAnalyzer.StatementKind.UPDATE ? affectedRows : 0,
                                analysis.kind() == SqlAstAnalyzer.StatementKind.DELETE ? affectedRows : 0,
                                0,
                                0,
                                0,
                                null,
                                null
                        ),
                        warnings
                );

                JdbcArtifact artifact = new JdbcArtifact(
                        analysis.kind(),
                        sql,
                        params,
                        analysis.tableName(),
                        analysis.whereClauseSql(),
                        pkCols,
                        Map.copyOf(beforeFingerprints),
                        affectedRows,
                        whereParamStart,
                        wherePlaceholderCount
                );

                return new DriverOutcome.Staged<>(verdict, blastRadius, diffs, preStateEntries, artifact);
            } finally {
                // Invariant 4: always roll back the savepoint and release DB locks immediately.
                try {
                    conn.rollback(sp);
                } catch (SQLException ignored) {}
                try {
                    conn.rollback();
                } catch (SQLException ignored) {}
                try {
                    conn.setAutoCommit(originalAutoCommit);
                } catch (SQLException ignored) {}
            }
        } catch (SQLException ex) {
            return new DriverOutcome.HardBlocked(
                    new BlastRadius(
                            BlastSeverity.HIGH,
                            "SQL rehearsal failed inside savepoint: " + ex.getMessage(),
                            new BlastRadiusMetrics(0, 0, 0, 0, 0, 0, null, null),
                            List.of("CRITICAL: Database rejected rehearsed SQL: " + ex.getMessage())
                    ),
                    List.of(),
                    false
            );
        }
    }

    @Override
    @Nullable
    public Object verifyPreState(
            @NotNull JdbcArtifact artifact,
            @NotNull Continuation<? super kotlin.Unit> continuation
    ) {
        if (artifact.kind() == SqlAstAnalyzer.StatementKind.INSERT) {
            return kotlin.Unit.INSTANCE;
        }
        try (Connection conn = dataSource.getConnection()) {
            verifyRowsMatch(conn, artifact);
        } catch (SQLException ex) {
            throw new RuntimeException("Failed to verify JDBC pre-state: " + ex.getMessage(), ex);
        }
        return kotlin.Unit.INSTANCE;
    }

    @Override
    @Nullable
    public Object commit(
            @NotNull JdbcArtifact artifact,
            @NotNull Continuation<? super String> continuation
    ) {
        try (Connection conn = dataSource.getConnection()) {
            boolean originalAutoCommit = conn.getAutoCommit();
            conn.setAutoCommit(false);
            try {
                if (artifact.kind() != SqlAstAnalyzer.StatementKind.INSERT) {
                    verifyRowsMatch(conn, artifact);
                }

                int affected;
                try (PreparedStatement ps = conn.prepareStatement(artifact.sql())) {
                    bindParams(ps, artifact.params());
                    affected = ps.executeUpdate();
                }

                if (affected != artifact.rehearsedAffectedRows()) {
                    conn.rollback();
                    throw new DryCommitException(
                            DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT,
                            "Affected row count drifted during commit on '" + artifact.tableName()
                                    + "'. Expected " + artifact.rehearsedAffectedRows() + ", got " + affected + ".",
                            Map.of(
                                    "table", artifact.tableName(),
                                    "expectedRows", artifact.rehearsedAffectedRows(),
                                    "actualRows", affected
                            ),
                            null
                    );
                }

                conn.commit();
                return "Committed " + artifact.kind() + " on '" + artifact.tableName()
                        + "' affecting " + affected + " row(s) after CAS fingerprint verification.";
            } catch (RuntimeException ex) {
                try {
                    conn.rollback();
                } catch (SQLException ignored) {}
                throw ex;
            } catch (SQLException ex) {
                try {
                    conn.rollback();
                } catch (SQLException ignored) {}
                throw new RuntimeException("JDBC commit failed: " + ex.getMessage(), ex);
            } finally {
                try {
                    conn.setAutoCommit(originalAutoCommit);
                } catch (SQLException ignored) {}
            }
        } catch (SQLException ex) {
            throw new RuntimeException("Could not acquire JDBC connection for commit: " + ex.getMessage(), ex);
        }
    }

    @Override
    public void discard(@NotNull JdbcArtifact artifact) {
        // Savepoint was already rolled back in rehearse(); nothing held.
    }

    private void verifyRowsMatch(Connection conn, JdbcArtifact artifact) throws SQLException {
        List<Object> whereParams = (artifact.whereParamCount() > 0
                && artifact.whereParamStartIndex() + artifact.whereParamCount() <= artifact.params().size())
                ? artifact.params().subList(
                        artifact.whereParamStartIndex(),
                        artifact.whereParamStartIndex() + artifact.whereParamCount())
                : List.of();

        Map<String, Map<String, Object>> currentRows = fetchRows(
                conn,
                "SELECT * FROM " + artifact.tableName() + " WHERE " + artifact.whereClauseSql(),
                whereParams,
                artifact.pkColumns(),
                maxRehearsalRows + 1
        );

        List<String> driftedPks = new ArrayList<>();
        if (currentRows.size() != artifact.beforeRowFingerprints().size()) {
            driftedPks.add("row-count-changed(" + artifact.beforeRowFingerprints().size()
                    + "->" + currentRows.size() + ")");
        }
        for (Map.Entry<String, String> expected : artifact.beforeRowFingerprints().entrySet()) {
            Map<String, Object> current = currentRows.get(expected.getKey());
            if (current == null || !Objects.equals(hashRow(current), expected.getValue())) {
                driftedPks.add(expected.getKey());
            }
        }
        if (!driftedPks.isEmpty()) {
            throw new DryCommitException(
                    DryCommitErrorCode.DC_ERR_STATE_DRIFT_CONFLICT,
                    "Concurrent database modification detected in '" + artifact.tableName()
                            + "' for row(s): " + String.join(", ", driftedPks) + ".",
                    Map.of("table", artifact.tableName(), "driftedRows", driftedPks),
                    null
            );
        }
    }

    private List<String> resolvePrimaryKeys(Connection conn, String tableName) throws SQLException {
        if (tableName == null) {
            return List.of();
        }
        DatabaseMetaData meta = conn.getMetaData();
        String unquoted = stripQuotes(tableName);
        List<String> pks = new ArrayList<>();
        for (String candidate : List.of(unquoted, unquoted.toUpperCase(Locale.ROOT), unquoted.toLowerCase(Locale.ROOT))) {
            try (ResultSet rs = meta.getPrimaryKeys(conn.getCatalog(), null, candidate)) {
                while (rs.next()) {
                    String col = rs.getString("COLUMN_NAME");
                    if (col != null && !pks.contains(col)) {
                        pks.add(col);
                    }
                }
            }
            if (!pks.isEmpty()) {
                break;
            }
        }
        return pks;
    }

    private Map<String, Map<String, Object>> fetchRows(
            Connection conn,
            String selectSql,
            List<Object> params,
            List<String> pkCols,
            int limit
    ) throws SQLException {
        Map<String, Map<String, Object>> rows = new LinkedHashMap<>();
        try (PreparedStatement ps = conn.prepareStatement(selectSql)) {
            bindParams(ps, params);
            ps.setMaxRows(limit);
            try (ResultSet rs = ps.executeQuery()) {
                ResultSetMetaData md = rs.getMetaData();
                int colCount = md.getColumnCount();
                int syntheticIdx = 0;
                while (rs.next()) {
                    Map<String, Object> row = new LinkedHashMap<>();
                    for (int i = 1; i <= colCount; i++) {
                        String col = md.getColumnLabel(i).toLowerCase(Locale.ROOT);
                        Object val = rs.getObject(i);
                        row.put(col, val);
                    }
                    String pkKey = buildPkKey(row, pkCols, syntheticIdx++);
                    rows.put(pkKey, row);
                }
            }
        }
        return rows;
    }

    private static String buildPkKey(Map<String, Object> row, List<String> pkCols, int fallbackIdx) {
        if (pkCols.isEmpty()) {
            return "row#" + fallbackIdx;
        }
        List<String> parts = new ArrayList<>();
        for (String pk : pkCols) {
            String key = pk.toLowerCase(Locale.ROOT);
            parts.add(key + "=" + row.get(key));
        }
        return String.join(",", parts);
    }

    private static String hashRow(Map<String, Object> row) {
        return PreStateMerkle.formatSha256Fingerprint(CanonicalJson.stringify(row));
    }

    private static String formatRowDiff(Map<String, Object> before, Map<String, Object> after) {
        if (after == null) {
            return "BEFORE: " + CanonicalJson.stringify(before) + " -> AFTER: <missing>";
        }
        List<String> changes = new ArrayList<>();
        for (Map.Entry<String, Object> entry : before.entrySet()) {
            String col = entry.getKey();
            Object b = entry.getValue();
            Object a = after.get(col);
            if (!Objects.equals(b, a)) {
                changes.add(col + ": " + b + " -> " + a);
            }
        }
        return changes.isEmpty() ? "(no column value changes)" : String.join(", ", changes);
    }

    private static void bindParams(PreparedStatement ps, List<Object> params) throws SQLException {
        for (int i = 0; i < params.size(); i++) {
            ps.setObject(i + 1, params.get(i));
        }
    }

    private static List<Object> extractParams(Object raw) {
        if (raw instanceof List<?> list) {
            return new ArrayList<>(list);
        }
        return List.of();
    }

    private static int countQuestionMarks(String sql) {
        int count = 0;
        boolean inSingle = false;
        for (int i = 0; i < sql.length(); i++) {
            char c = sql.charAt(i);
            if (c == '\'' && (i == 0 || sql.charAt(i - 1) != '\\')) {
                inSingle = !inSingle;
            } else if (c == '?' && !inSingle) {
                count++;
            }
        }
        return count;
    }

    private static String stripQuotes(String identifier) {
        return identifier.replace("\"", "").replace("`", "");
    }
}
