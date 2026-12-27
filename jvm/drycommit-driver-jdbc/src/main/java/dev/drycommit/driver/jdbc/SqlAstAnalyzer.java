package dev.drycommit.driver.jdbc;

import net.sf.jsqlparser.JSQLParserException;
import net.sf.jsqlparser.expression.Expression;
import net.sf.jsqlparser.expression.LongValue;
import net.sf.jsqlparser.expression.StringValue;
import net.sf.jsqlparser.expression.operators.conditional.AndExpression;
import net.sf.jsqlparser.expression.operators.conditional.OrExpression;
import net.sf.jsqlparser.expression.operators.relational.EqualsTo;
import net.sf.jsqlparser.expression.operators.relational.ParenthesedExpressionList;
import net.sf.jsqlparser.parser.CCJSqlParserUtil;
import net.sf.jsqlparser.statement.Statement;
import net.sf.jsqlparser.statement.Statements;
import net.sf.jsqlparser.statement.alter.Alter;
import net.sf.jsqlparser.statement.delete.Delete;
import net.sf.jsqlparser.statement.drop.Drop;
import net.sf.jsqlparser.statement.insert.Insert;
import net.sf.jsqlparser.statement.select.Select;
import net.sf.jsqlparser.statement.truncate.Truncate;
import net.sf.jsqlparser.statement.update.Update;

/**
 * Parses SQL via JSqlParser AST to classify read-only queries, redline DDL/unbounded mutations,
 * and safe-to-rehearse DML statements.
 */
public final class SqlAstAnalyzer {

    public enum StatementKind {
        SELECT,
        INSERT,
        UPDATE,
        DELETE,
        HARD_BLOCKED
    }

    public record SqlAnalysis(
            StatementKind kind,
            String tableName,
            String whereClauseSql,
            String reason
    ) {
        public boolean isBlocked() {
            return kind == StatementKind.HARD_BLOCKED;
        }
    }

    private SqlAstAnalyzer() {}

    public static SqlAnalysis analyze(String sql) {
        if (sql == null || sql.isBlank()) {
            return new SqlAnalysis(StatementKind.HARD_BLOCKED, null, null, "SQL statement must not be empty.");
        }

        Statements statements;
        try {
            statements = CCJSqlParserUtil.parseStatements(sql);
        } catch (JSQLParserException ex) {
            return new SqlAnalysis(
                    StatementKind.HARD_BLOCKED,
                    null,
                    null,
                    "SQL could not be parsed safely: " + ex.getMessage()
            );
        }

        if (statements.size() != 1) {
            return new SqlAnalysis(
                    StatementKind.HARD_BLOCKED,
                    null,
                    null,
                    "Multi-statement SQL batches are forbidden (" + statements.size() + " statements detected)."
            );
        }

        Statement stmt = statements.get(0);
        if (stmt instanceof Select) {
            return new SqlAnalysis(StatementKind.SELECT, null, null, "Read-only SELECT query.");
        }
        if (stmt instanceof Drop || stmt instanceof Truncate || stmt instanceof Alter) {
            return new SqlAnalysis(
                    StatementKind.HARD_BLOCKED,
                    null,
                    null,
                    "Destructive DDL statement '" + stmt.getClass().getSimpleName().toUpperCase() + "' is forbidden."
            );
        }
        if (stmt instanceof Insert insert) {
            String table = insert.getTable() != null ? insert.getTable().getFullyQualifiedName() : null;
            return new SqlAnalysis(StatementKind.INSERT, table, null, "INSERT mutation.");
        }
        if (stmt instanceof Delete delete) {
            String table = delete.getTable() != null ? delete.getTable().getFullyQualifiedName() : null;
            Expression where = delete.getWhere();
            if (where == null || isTrivialTautology(where)) {
                return new SqlAnalysis(
                        StatementKind.HARD_BLOCKED,
                        table,
                        null,
                        "Unbounded DELETE without a selective WHERE predicate is forbidden."
                );
            }
            return new SqlAnalysis(StatementKind.DELETE, table, where.toString(), "DELETE mutation with WHERE predicate.");
        }
        if (stmt instanceof Update update) {
            String table = update.getTable() != null ? update.getTable().getFullyQualifiedName() : null;
            Expression where = update.getWhere();
            if (where == null || isTrivialTautology(where)) {
                return new SqlAnalysis(
                        StatementKind.HARD_BLOCKED,
                        table,
                        null,
                        "Unbounded UPDATE without a selective WHERE predicate is forbidden."
                );
            }
            return new SqlAnalysis(StatementKind.UPDATE, table, where.toString(), "UPDATE mutation with WHERE predicate.");
        }

        return new SqlAnalysis(
                StatementKind.HARD_BLOCKED,
                null,
                null,
                "Unsupported SQL statement type '" + stmt.getClass().getSimpleName() + "'."
        );
    }

    static boolean isTrivialTautology(Expression raw) {
        if (raw == null) {
            return true;
        }
        if (raw instanceof ParenthesedExpressionList<?> paren && paren.size() == 1) {
            Object inner = paren.get(0);
            if (inner instanceof Expression innerExpr) {
                return isTrivialTautology(innerExpr);
            }
        }
        if (raw instanceof OrExpression or) {
            return isTrivialTautology(or.getLeftExpression()) || isTrivialTautology(or.getRightExpression());
        }
        if (raw instanceof AndExpression and) {
            return isTrivialTautology(and.getLeftExpression()) && isTrivialTautology(and.getRightExpression());
        }
        String compact = raw.toString().trim().replaceAll("\\s+", " ").toLowerCase();
        if ("true".equals(compact) || "1".equals(compact)) {
            return true;
        }
        if (raw instanceof EqualsTo eq) {
            Expression left = eq.getLeftExpression();
            Expression right = eq.getRightExpression();
            if (left instanceof LongValue l && right instanceof LongValue r && l.getValue() == r.getValue()) {
                return true;
            }
            if (left instanceof StringValue l && right instanceof StringValue r && l.getValue().equals(r.getValue())) {
                return true;
            }
            return left.toString().trim().equalsIgnoreCase(right.toString().trim());
        }
        return false;
    }
}
