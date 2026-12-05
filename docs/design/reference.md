> Snapshot of the Reference tab of the design doc [Normal Form: a universal agent language for SQL databases](https://claude.ai/artifact/GuS9uLhsSwdfBaEH4e9AXm), exported 2026-12-05. The doc is the source of truth; this copy is for reading beside the code. The repository's [ROADMAP](../ROADMAP.md) changes the doc's phase order: PostgreSQL comes first.

# Reference

This tab holds the material behind the guide: the two contracts of the prototype, and the engine matrix with the vendor pages behind it. The complete files are in `handoff/assay-prototype/` in the replica repository.


## The script API

These are the globals of a script, from `types/script.d.ts`.

`ts
// The default source
declare const sql: SqlTag;
declare const catalog: Catalog;
// Other sources, and the run's own workspace
declare function source(name: string): Source;
declare const sources: readonly Source[];
declare const local: Local;
// Writes: a change is proposed, reported, and applied only with approval
declare function propose(statement: Query<any>): Promise<Change>;
declare function apply(change: Change): Promise<Applied>;
// Control flow
declare function parallel<T extends readonly (() => unknown)[] | []>(
  thunks: T,
): Promise<{ -readonly [K in keyof T]: T[K] extends () => infer R ? Awaited<R> | null : never }>;
declare function pipeline<I, A>(items: readonly I[], s1: Stage<I, I, A>): Promise<(A | null)[]>;
declare function phase(title: string): void;
declare function log(message: string): void;
// Limits and outputs
declare const budget: { readonly statements: Meter; readonly rows: Meter; readonly seconds: Meter };
declare function save(name: string, rows: readonly object[]): Promise<Artifact>;

/** A statement that has not been sent. Await it to run it. Put it inside another sql`...` to splice it. */
interface Query<R = Row> extends PromiseLike<Rows<R>> {
  opts(options: CallOptions): Query<R>;
  /** Column names and types, from a prepare. Nothing runs. */
  describe(): Promise<Column[]>;
  /** The optimizer's estimate. Nothing runs. */
  explain(): Promise<Estimate>;
}

interface SqlTag {
  <R = Row>(strings: TemplateStringsArray, ...values: readonly (Bindable | Fragment | Query<any>)[]): Query<R>;
  /** A name. Plain names are written bare, so the engine's own case rule applies; other names are quoted. */
  id(...names: string[]): Fragment;
  /** The engine's row-limit clause. */
  limit(n: number): Fragment;
  /** A date as text: 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. */
  bucket(unit: "year" | "month" | "day", expr: Fragment | Query<any>): Fragment;
  /** An exact decimal that arrives as a fixed-scale string on every engine. */
  decimal(expr: Fragment | Query<any>, scale: number): Fragment;
}

interface Change {
  token: string;
  source: string;
  verb: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  statement: string;
  params: unknown[];
  affected: number;
  sample: { before: Row[]; after: Row[] };
  approved: boolean;
}
`


## The adapter contract

This is what one database implements, from `adapter.d.ts`. The prototype has no `cancel` call yet.

`ts
interface Adapter {
  /** The source name the script uses. */
  readonly name: string;
  readonly card: DialectCard;
  /** Per-engine SQL for the portable fragments that are not plain text substitution. */
  readonly fragments: {
    bucket(unit: "year" | "month" | "day", expr: string): string;
    decimal(expr: string, scale: number): string;
  };
  /** Prepare only. Nothing runs. Throws AssayError for a statement the engine does not accept. */
  describe(text: string): Promise<Column[]>;
  /** Run on the read path. The engine itself refuses a write. Fetches at most maxRows + 1 rows. */
  execute(text: string, params: unknown[], options: { maxRows: number }): Promise<ExecuteResult>;
  /** The optimizer's estimate, without running. `estimatedRows` is null when the engine has none. */
  explain(text: string, params: unknown[]): Promise<{ estimatedRows: number | null; plan: string }>;
  catalog: {
    schemas(): Promise<CatalogSchema[]>;
    tables(schema?: string): Promise<CatalogTable[]>;
    columns(table: string): Promise<CatalogColumn[]>;
    keys(table: string): Promise<CatalogKey[]>;
  };
  /** The write path: a separate, writable connection. Commits only when `commit` is true and `fn` resolves. */
  transaction<T>(fn: (tx: Transaction) => Promise<T>, options: { commit: boolean }): Promise<T>;
  close(): Promise<void>;
}

interface DialectCard {
  engine: string;
  version: string;
  parameters: { style: "question" | "numbered" };          // ?  or  $1
  identifiers: { quote: '"' | "`" | "["; unquotedFold: "lower" | "upper" | "none" };
  limit: "limit" | "fetch-first" | "top";
  catalog: string;
  features: {
    describe: boolean;
    describeExpressionTypes: boolean;
    exactDecimal: boolean;
    rowEstimate: boolean;
    returning: boolean;
    readOnly: "connection" | "transaction";
    concurrentStatements: boolean;
  };
  notes: string[];
}

interface AssayError {
  code: "UNKNOWN_COLUMN" | "UNKNOWN_TABLE" | "SYNTAX" | "READ_ONLY" | "TYPE" | "OTHER";
  sqlstate?: string;
  message: string;
  position?: number;
  candidates?: string[];
}
`


## Engine matrix

The tables were compiled from vendor documentation on 5 December 2026. Versions read: PostgreSQL 19, MySQL 8.4, SQL Server 2025, Oracle 19c to 26ai, IBM i 7.5 and 7.6, Db2 for Linux, UNIX and Windows 12.1, DuckDB 2.0, Trino 483, ADBC release 25. "Not confirmed" means that no official page was found that states it.


### Describe without running

| Engine | Mechanism | Limit |
|---|---|---|
| PostgreSQL | Parse and Describe messages in the wire protocol | None found |
| MySQL | `COM_STMT_PREPARE` returns column definitions | Left out if the client switched off result metadata |
| SQL Server | `sp_describe_first_result_set` | First result set only |
| Oracle | `OCIStmtExecute` with `OCI_DESCRIBE_ONLY` | `DBMS_SQL.PARSE` runs DDL when it parses, so it is not a safe substitute |
| Db2 for i | `PREPARE` and `DESCRIBE OUTPUT` | Not confirmed for JDBC metadata |
| SQLite | `sqlite3_prepare`, `column_name`, `column_decltype` | A declared type exists only for a direct table column |
| DuckDB | `DESCRIBE` of a query | Names and types only |
| Snowflake | `cursor.describe()` in the Python connector | Not confirmed for other drivers |
| BigQuery | A job with `dryRun=true` returns the schema | GoogleSQL only |
| Trino | `PREPARE` and `DESCRIBE OUTPUT` | None found |
| ClickHouse | `DESCRIBE (SELECT …)` | None found |


### Read-only that the engine enforces

| Engine | Setting | Caveat |
|---|---|---|
| PostgreSQL | `default_transaction_read_only`, `SET TRANSACTION READ ONLY` | The session can switch it off. Writes to temporary tables are allowed |
| MySQL | `START TRANSACTION READ ONLY`, `SET SESSION TRANSACTION READ ONLY` | The session can switch it off. Temporary tables are writable |
| SQL Server | None for a session. `ALTER DATABASE … SET READ_ONLY` | `ApplicationIntent=ReadOnly` only routes the connection |
| Oracle | `SET TRANSACTION READ ONLY`. `ALTER SESSION SET READ_ONLY=TRUE` from 23ai | The first lasts one transaction. The session can reset the second |
| Db2 for i | `SET TRANSACTION READ ONLY` | The JDBC property `access=read only` is checked in the driver |
| SQLite | Open with `SQLITE_OPEN_READONLY` | `PRAGMA query_only` can be switched off by SQL |
| DuckDB | `access_mode=READ_ONLY` | File access is a separate setting, `enable_external_access` |
| Snowflake | None found | The role's privileges |
| BigQuery | None | IAM roles |
| Trino | `START TRANSACTION READ ONLY` | Enforcement by each connector is not confirmed |
| ClickHouse | `readonly=1` | The session cannot undo it |


### Estimate before running

| Engine | Mechanism | Returns | Caveat |
|---|---|---|---|
| PostgreSQL | `EXPLAIN (FORMAT JSON)` | Rows, cost | `ANALYZE` runs the statement |
| MySQL | `EXPLAIN FORMAT=JSON` | Rows per scan, cost | `ANALYZE` runs the statement |
| SQL Server | `SET SHOWPLAN_XML ON` | Rows, cost, as XML | A session mode, in its own batch |
| Oracle | `EXPLAIN PLAN` | Cost | Writes rows to a plan table |
| Db2 for i | None in SQL. Visual Explain | Nothing readable through SQL | The query governor refuses on its own estimate |
| SQLite | `EXPLAIN QUERY PLAN` | No rows, no cost | The format is declared unstable |
| DuckDB | `EXPLAIN (FORMAT json)` | Estimated rows | No cost |
| Snowflake | `EXPLAIN USING JSON` | Partitions and bytes, as upper bounds | No rows, no cost |
| BigQuery | Dry run | Bytes processed | No `EXPLAIN` statement |
| Trino | `EXPLAIN (FORMAT JSON)` | Rows, bytes, CPU cost | Empty without table statistics |
| ClickHouse | `EXPLAIN ESTIMATE` | Rows, marks, parts | MergeTree tables only |


### Parameter marker and row limit

| Engine | Marker | Row limit |
|---|---|---|
| PostgreSQL | `$1` | `LIMIT n`, `FETCH FIRST n ROWS ONLY` |
| MySQL | `?` | `LIMIT n` |
| SQL Server | `@name` | `TOP (n)`, `OFFSET … FETCH` |
| Oracle | `:name`, `:1` | `FETCH FIRST n ROWS ONLY` |
| Db2 for i | `?` | `FETCH FIRST n ROWS ONLY`, `LIMIT` accepted |
| SQLite | `?`, `?NNN`, `:a`, `@a`, `$a` | `LIMIT n` |
| DuckDB | `?`, `$1`, `$name` | `LIMIT n` |
| Snowflake | `?`, and `:name` in some drivers | `LIMIT n`, `FETCH FIRST`, `TOP n` |
| BigQuery | `@name` or `?`, never both | `LIMIT n` |
| Trino | `?` | `LIMIT n`, `FETCH FIRST n ROWS ONLY` |
| ClickHouse | `{name:Type}` | `LIMIT n`, `TOP n` |


### Catalog

| Engine | `information_schema` | Native catalog |
|---|---|---|
| PostgreSQL | Yes | `pg_catalog` |
| MySQL | Yes | The same schema |
| SQL Server | Yes | `sys.*` catalog views |
| Oracle | No | `ALL_`, `USER_` and `DBA_` views |
| Db2 for i | Partly: ISO views in `QSYS2` and `SYSIBM` | `QSYS2.SYSTABLES`, `QSYS2.SYSCOLUMNS` |
| SQLite | No | `sqlite_schema`, `PRAGMA table_info` |
| DuckDB | Yes | `duckdb_tables()`, `duckdb_columns()` |
| Snowflake | Yes, for each database | `SHOW` commands, `ACCOUNT_USAGE` |
| BigQuery | Partly: by dataset or region | The REST API |
| Trino | Yes, for each catalog | `system.metadata`, `system.runtime` |
| ClickHouse | Partly | `system.tables`, `system.columns` |


### Timeout and cancel

| Engine | Timeout | Cancel |
|---|---|---|
| PostgreSQL | `statement_timeout`, `transaction_timeout` | `pg_cancel_backend(pid)` |
| MySQL | `max_execution_time`, for read-only `SELECT` | `KILL QUERY id` |
| SQL Server | None on the server. The client's command timeout | An attention signal from the client. `KILL` ends the whole session |
| Oracle | Resource Manager | `ALTER SYSTEM CANCEL SQL` |
| Db2 for i | `QRYTIMLMT`, based on the estimate | `QSYS2.CANCEL_SQL` |
| SQLite | None | `sqlite3_interrupt()` |
| DuckDB | None found | `duckdb_interrupt()` |
| Snowflake | `STATEMENT_TIMEOUT_IN_SECONDS` | `SYSTEM$CANCEL_QUERY` |
| BigQuery | `jobTimeoutMs`, best effort | `jobs.cancel`, asynchronous |
| Trino | `query_max_execution_time` | `system.runtime.kill_query()` |
| ClickHouse | `max_execution_time` | `KILL QUERY` |


### Trial writes

| Engine | A schema change in a transaction | Savepoints | Clone or branch |
|---|---|---|---|
| PostgreSQL | Rolls back | Yes | None in the engine. Neon offers branches |
| MySQL | Commits | Yes | None found |
| SQL Server | Mostly rolls back | Yes | Database snapshot, read-only |
| Oracle | Commits | Yes | Snapshot copy of a pluggable database |
| Db2 for i | Rolls back, under commitment control with journaling | Yes | None found |
| SQLite | Rolls back | Yes | None. `VACUUM INTO` is a full copy |
| DuckDB | Not confirmed | Not confirmed | None found |
| Snowflake | Commits | No | Zero-copy `CLONE` |
| BigQuery | Refused, except temporary objects | None documented | Table `CLONE` |
| Trino | Depends on the connector | None documented | Not confirmed |
| ClickHouse | Transactions are experimental | No | `CREATE TABLE … CLONE AS` |


### ADBC driver

| Engine | Driver |
|---|---|
| PostgreSQL, SQLite | Apache Arrow project |
| DuckDB, ClickHouse | The vendor |
| MySQL, SQL Server, Snowflake, BigQuery, Trino | Third party: ADBC Driver Foundry |
| Oracle, Db2 | None listed |


## Vendor pages

- **PostgreSQL**: [protocol flow](https://www.postgresql.org/docs/current/protocol-flow.html), [SET TRANSACTION](https://www.postgresql.org/docs/current/sql-set-transaction.html), [client settings](https://www.postgresql.org/docs/current/runtime-config-client.html), [EXPLAIN](https://www.postgresql.org/docs/current/sql-explain.html), [information schema](https://www.postgresql.org/docs/current/information-schema.html), [admin functions](https://www.postgresql.org/docs/current/functions-admin.html)
- **MySQL**: [COM_STMT_PREPARE](https://dev.mysql.com/doc/dev/mysql-server/latest/page_protocol_com_stmt_prepare.html), [SET TRANSACTION](https://dev.mysql.com/doc/refman/8.4/en/set-transaction.html), [EXPLAIN](https://dev.mysql.com/doc/refman/8.4/en/explain.html), [implicit commit](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html), [KILL](https://dev.mysql.com/doc/refman/8.4/en/kill.html)
- **SQL Server**: [sp_describe_first_result_set](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-describe-first-result-set-transact-sql), [ALTER DATABASE SET options](https://learn.microsoft.com/en-us/sql/t-sql/statements/alter-database-transact-sql-set-options), [SET SHOWPLAN_XML](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-showplan-xml-transact-sql), [catalog views](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/catalog-views-transact-sql), [KILL](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/kill-transact-sql)
- **Oracle**: [SQL statements in OCI](https://docs.oracle.com/en/database/oracle/oracle-database/19/lnoci/using-sql_statements-in-oci.html), [SET TRANSACTION](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/SET-TRANSACTION.html), [READ_ONLY parameter](https://docs.oracle.com/en/database/oracle/oracle-database/23/refrn/READ_ONLY.html), [EXPLAIN PLAN](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/EXPLAIN-PLAN.html), [COMMIT](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/COMMIT.html)
- **Db2 for i**: [DESCRIBE](https://www.ibm.com/docs/en/i/7.5.0?topic=statements-describe), [PREPARE](https://www.ibm.com/docs/en/i/7.5.0?topic=statements-prepare), [SET TRANSACTION](https://www.ibm.com/docs/en/i/7.5.0?topic=statements-set-transaction), [JDBC properties](https://jt400.sourceforge.net/com/ibm/as400/access/doc-files/JDBCProperties.html), [predictive query governor](https://www.ibm.com/docs/en/i/7.6.0?topic=tools-predictive-query-governor), [catalog tables](https://www.ibm.com/docs/en/i/7.5.0?topic=views-i-catalog-tables)
- **SQLite**: [column_decltype](https://sqlite.org/c3ref/column_decltype.html), [opening a database](https://www.sqlite.org/c3ref/open.html), [PRAGMA](https://www.sqlite.org/pragma.html), [EXPLAIN QUERY PLAN](https://www.sqlite.org/eqp.html), [interrupt](https://www.sqlite.org/c3ref/interrupt.html)
- **DuckDB**: [DESCRIBE](https://duckdb.org/docs/stable/guides/meta/describe.html), [configuration](https://duckdb.org/docs/stable/configuration/overview.html), [EXPLAIN](https://duckdb.org/docs/stable/guides/meta/explain.html), [information schema](https://duckdb.org/docs/stable/sql/meta/information_schema.html), [transactions](https://duckdb.org/docs/stable/sql/statements/transactions.html)
- **Snowflake**: [Python connector API](https://docs.snowflake.com/en/developer-guide/python-connector/python-connector-api), [EXPLAIN](https://docs.snowflake.com/en/sql-reference/sql/explain), [transactions](https://docs.snowflake.com/en/sql-reference/transactions), [CREATE CLONE](https://docs.snowflake.com/en/sql-reference/sql/create-clone), [parameters](https://docs.snowflake.com/en/sql-reference/parameters)
- **BigQuery**: [Job resource](https://cloud.google.com/bigquery/docs/reference/rest/v2/Job), [parameterized queries](https://docs.cloud.google.com/bigquery/docs/parameterized-queries), [transactions](https://cloud.google.com/bigquery/docs/transactions), [table clones](https://docs.cloud.google.com/bigquery/docs/table-clones-intro)
- **Trino**: [DESCRIBE OUTPUT](https://trino.io/docs/current/sql/describe-output.html), [START TRANSACTION](https://trino.io/docs/current/sql/start-transaction.html), [EXPLAIN](https://trino.io/docs/current/sql/explain.html), [system connector](https://trino.io/docs/current/connector/system.html)
- **ClickHouse**: [DESCRIBE](https://clickhouse.com/docs/sql-reference/statements/describe-table), [permissions for queries](https://clickhouse.com/docs/operations/settings/permissions-for-queries), [EXPLAIN](https://clickhouse.com/docs/sql-reference/statements/explain), [transactions](https://clickhouse.com/docs/guides/developer/transactional), [KILL](https://clickhouse.com/docs/sql-reference/statements/kill)
- **ADBC**: [driver status](https://arrow.apache.org/adbc/current/driver/status.html), [ADBC Driver Foundry](https://adbc-drivers.org/)

