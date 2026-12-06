// Everything the sidecar knows about MySQL: the dialect card, the identity, the catalog, the error mapping and the
// conversion of values to the wire values of spec/adapter.d.ts.
//
// Each statement runs on a connection of its own from the pool Toolbox opened, which the sidecar sets READ ONLY for
// the session and closes afterwards instead of returning it. A session setting is needed because MySQL's
// START TRANSACTION READ ONLY lets DDL through (DDL commits the transaction first); closing the connection is needed
// because MySQL has no SET LOCAL, so the session's settings, and anything a statement leaves behind such as a
// GET_LOCK lock, would otherwise reach the next statement or one of Toolbox's own tools on the same pool.
//
// The driver drops its connection when a context ends but leaves the statement running on the server, so the
// sidecar stops a statement itself with KILL QUERY from another connection: at its deadline, when nf cancels it,
// and when it has read maxRows + 1 rows.
package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	mysqldriver "github.com/go-sql-driver/mysql"
)

type mysqlDB struct {
	pool       *sql.DB
	cardOf     map[string]any
	identityOf map[string]any
}

func (m *mysqlDB) card() map[string]any     { return m.cardOf }
func (m *mysqlDB) identity() map[string]any { return m.identityOf }

// describeMs bounds describe, which MySQL answers without running the statement unless the statement has a WITH
// clause or derived table that MySQL materializes first.
const describeMs = 5_000

// openMySQL signs on to the pool Toolbox opened.
func openMySQL(ctx context.Context, pool *sql.DB) (*mysqlDB, error) {
	m := &mysqlDB{pool: pool}
	if err := m.signOn(ctx); err != nil {
		return nil, err
	}
	return m, nil
}

// The privileges of the signed-on account, at every level. Roles granted to the account are not followed.
const mysqlIdentitySQL = `SELECT p.PRIVILEGE_TYPE AS privilege, p.lvl AS lvl, CURRENT_USER() AS who, VERSION() AS version
FROM (SELECT PRIVILEGE_TYPE, 'global' AS lvl, GRANTEE FROM information_schema.USER_PRIVILEGES
      UNION ALL SELECT PRIVILEGE_TYPE, 'schema', GRANTEE FROM information_schema.SCHEMA_PRIVILEGES
      UNION ALL SELECT PRIVILEGE_TYPE, 'table', GRANTEE FROM information_schema.TABLE_PRIVILEGES) AS p
WHERE p.GRANTEE = CONCAT('''', SUBSTRING_INDEX(CURRENT_USER(), '@', 1), '''@''', SUBSTRING_INDEX(CURRENT_USER(), '@', -1), '''')`

// Privileges that reach past a read-only session: SUPER can turn read-only off for everyone, FILE reads and writes
// the server's files.
var mysqlUnsafe = map[string]bool{"SUPER": true, "FILE": true}

// Privileges that change data or schema.
var mysqlWrites = map[string]bool{
	"INSERT": true, "UPDATE": true, "DELETE": true, "CREATE": true, "DROP": true, "ALTER": true, "INDEX": true,
	"CREATE VIEW": true, "TRIGGER": true, "CREATE ROUTINE": true, "ALTER ROUTINE": true, "EVENT": true,
}

func (m *mysqlDB) signOn(ctx context.Context) error {
	who, err := m.read(ctx, "SELECT CURRENT_USER() AS who, VERSION() AS version", nil, -1, capMs, false)
	if err != nil {
		return err
	}
	privs, err := m.read(ctx, mysqlIdentitySQL, nil, -1, capMs, false)
	if err != nil {
		return err
	}
	var unsafe, writes []string
	seen := map[string]bool{}
	for _, r := range privs.Rows {
		p, lvl := fmt.Sprint(r[0]), fmt.Sprint(r[1])
		reason := fmt.Sprintf("%s (%s)", p, lvl)
		if seen[reason] {
			continue
		}
		seen[reason] = true
		if mysqlUnsafe[p] {
			unsafe = append(unsafe, reason)
		} else if mysqlWrites[p] {
			writes = append(writes, reason)
		}
	}
	m.identityOf = map[string]any{
		"user":     who.Rows[0][0],
		"safe":     len(unsafe) == 0,
		"canWrite": len(writes) > 0 || len(unsafe) > 0,
		"reasons":  append(append([]string{}, unsafe...), writes...),
	}
	m.cardOf = mysqlCard(fmt.Sprint(who.Rows[0][1]))
	return nil
}

// mysqlCard is the dialect card. Its guard is empty, as on every Toolbox source: the identity, the read-only session
// and the source's block list in nf.yaml decide what may run. It has no exposing lists, because the driver does not
// report which table column a result column reads, so a source with restricted columns is refused.
func mysqlCard(version string) map[string]any {
	return map[string]any{
		"contract":   "1.1",
		"engine":     "mysql",
		"version":    version,
		"level":      2,
		"parameters": map[string]any{"style": "question"},
		"identifiers": map[string]any{
			"quote": "`", "unquotedFold": "none",
		},
		"limit":   "limit",
		"catalog": "information_schema",
		"features": map[string]any{
			"describe": true, "describeExpressionTypes": true, "exactDecimal": true, "rowEstimate": true,
			"returning": false, "readOnly": "connection", "concurrentStatements": false, "columnOrigin": false,
		},
		"guard": map[string]any{"sideEffectRoutines": []string{}, "sessionStatements": []string{}},
		"notes": []string{
			"This is MySQL through an MCP Toolbox source. The Toolbox file decides the connection and the identity; nf refuses no routine on its own, so what may run is what the identity may do, less the source's block list in nf.yaml.",
			"Parameters are ?, in order. Quote a name with backticks. Column names ignore case; whether table names do depends on the server's lower_case_table_names.",
			"Each statement runs on a fresh connection whose session is READ ONLY, so a SET, USE, temporary table or GET_LOCK lasts for that one statement only.",
			"One statement per call.",
			"DECIMAL arrives as a string; BIGINT arrives as a string when it does not fit a JavaScript number.",
			"TIMESTAMP arrives in UTC with a Z; DATETIME arrives with no zone. A fraction of a second loses its trailing zeros.",
			"YEAR arrives as an integer; TIME, ENUM and SET arrive as text. BIT, BINARY, VARBINARY and BLOB arrive as base64.",
			"describe answers at once without running the statement, unless the statement has a WITH clause or a derived table that MySQL materializes first; it then stops after 5 seconds.",
		},
	}
}

// portable gives the portable type of a type name as the driver reports it (UNSIGNED and all), or as
// information_schema.COLUMNS.DATA_TYPE gives it.
func portable(native string) string {
	switch strings.TrimPrefix(strings.ToUpper(native), "UNSIGNED ") {
	case "TINYINT", "SMALLINT", "MEDIUMINT", "INT", "INTEGER", "BIGINT", "YEAR":
		return "integer"
	case "DECIMAL", "NUMERIC":
		return "decimal"
	case "FLOAT", "DOUBLE", "REAL":
		return "float"
	case "CHAR", "VARCHAR", "TINYTEXT", "TEXT", "MEDIUMTEXT", "LONGTEXT", "ENUM", "SET", "TIME":
		return "text"
	case "DATE":
		return "date"
	case "DATETIME", "TIMESTAMP":
		return "timestamp"
	case "JSON":
		return "json"
	case "BINARY", "VARBINARY", "TINYBLOB", "BLOB", "MEDIUMBLOB", "LONGBLOB", "BIT":
		return "bytes"
	}
	return "unknown"
}

func mysqlColumns(cts []*sql.ColumnType) ([]column, error) {
	seen := map[string]bool{}
	cols := make([]column, len(cts))
	for i, ct := range cts {
		if seen[ct.Name()] {
			return nil, &dbError{Code: "OTHER", Message: fmt.Sprintf("the result has more than one column named %s: give each column a distinct alias (expr AS name)", ct.Name())}
		}
		seen[ct.Name()] = true
		native := strings.ToLower(ct.DatabaseTypeName())
		c := column{Name: ct.Name(), Type: portable(native), NativeType: native}
		if c.Type == "decimal" {
			if _, s, ok := ct.DecimalSize(); ok {
				scale := int(s)
				c.Scale = &scale
			}
		}
		cols[i] = c
	}
	return cols, nil
}

// mysqlWire converts one value, as the driver gives it, to its wire value (spec/adapter.d.ts).
func mysqlWire(v any, c column) any {
	switch x := v.(type) {
	case nil:
		return nil
	case time.Time:
		switch {
		case c.Type == "date":
			return x.Format("2006-01-02")
		case c.NativeType == "timestamp":
			return x.UTC().Format("2006-01-02T15:04:05.999999") + "Z"
		default:
			return x.Format("2006-01-02T15:04:05.999999")
		}
	case int64:
		if x > maxSafe || x < -maxSafe {
			return strconv.FormatInt(x, 10)
		}
		return x
	case uint64:
		if x > maxSafe {
			return strconv.FormatUint(x, 10)
		}
		return int64(x)
	case float32:
		return float64(x)
	case float64:
		return x
	case []byte:
		switch c.Type {
		case "bytes":
			return base64.StdEncoding.EncodeToString(x)
		case "json":
			return json.RawMessage(x)
		case "integer":
			if n, err := strconv.ParseInt(string(x), 10, 64); err == nil && n <= maxSafe && n >= -maxSafe {
				return n
			}
		case "float":
			if f, err := strconv.ParseFloat(string(x), 64); err == nil {
				return f
			}
		}
		return string(x)
	}
	return fmt.Sprint(v)
}

// mysqlArgs binds the script's parameters: numbers that fit an int64 as integers, other numbers as their text
// (MySQL converts it exactly), objects as JSON text. MySQL has no arrays.
func mysqlArgs(params []any) ([]any, error) {
	out := make([]any, len(params))
	for i, v := range params {
		switch x := v.(type) {
		case nil, string, bool:
			out[i] = x
		case json.Number:
			if n, err := x.Int64(); err == nil {
				out[i] = n
			} else {
				out[i] = x.String()
			}
		case float64:
			out[i] = x
		case []any:
			return nil, &dbError{Code: "TYPE", Message: fmt.Sprintf("parameter %d is an array, and MySQL has no array type: pass each value as its own parameter", i+1)}
		default:
			b, err := json.Marshal(x)
			if err != nil {
				return nil, &dbError{Code: "TYPE", Message: fmt.Sprintf("parameter %d: %v", i+1, err)}
			}
			out[i] = string(b)
		}
	}
	return out, nil
}

// session takes a connection of its own for one statement and makes its session read-only, in UTC. The connection
// is closed by discard, never returned to the pool.
func (m *mysqlDB) session(ctx context.Context) (*sql.Conn, int64, error) {
	conn, err := m.pool.Conn(ctx)
	if err != nil {
		return nil, 0, err
	}
	bg := context.Background()
	var id int64
	if _, err = conn.ExecContext(bg, "SET SESSION transaction_read_only = ON, time_zone = '+00:00'"); err == nil {
		err = conn.QueryRowContext(bg, "SELECT CONNECTION_ID()").Scan(&id)
	}
	if err != nil {
		discard(conn)
		return nil, 0, err
	}
	return conn, id, nil
}

// discard closes a connection instead of returning it to the pool.
func discard(conn *sql.Conn) {
	_ = conn.Raw(func(any) error { return driver.ErrBadConn })
	_ = conn.Close()
}

// stopper stops the statement on connection id with KILL QUERY, repeated until the statement has ended, because a
// KILL that arrives before the statement starts stops nothing.
type stopper struct {
	once sync.Once
	done chan struct{}
	pool *sql.DB
	id   int64
}

func (s *stopper) stop() {
	s.once.Do(func() {
		go func() {
			for {
				_, _ = s.pool.ExecContext(context.Background(), fmt.Sprintf("KILL QUERY %d", s.id))
				select {
				case <-s.done:
					return
				case <-time.After(200 * time.Millisecond):
				}
			}
		}()
	})
}

// read runs one statement on the read path. maxRows < 0 reads every row. MySQL gives no column origins.
func (m *mysqlDB) read(ctx context.Context, sqlText string, params []any, maxRows int, timeoutMs int, _ bool) (*result, error) {
	if ctx.Err() != nil {
		return nil, cancelledMySQL()
	}
	args, err := mysqlArgs(params)
	if err != nil {
		return nil, err
	}
	conn, id, err := m.session(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil, cancelledMySQL()
		}
		return nil, m.mapError(err)
	}
	defer discard(conn)

	st := &stopper{done: make(chan struct{}), pool: m.pool, id: id}
	defer close(st.done)
	var stopped bool
	var mu sync.Mutex
	halt := func() {
		mu.Lock()
		stopped = true
		mu.Unlock()
		st.stop()
	}
	defer context.AfterFunc(ctx, halt)()
	defer time.AfterFunc(time.Duration(max(1, min(timeoutMs, 24*3600*1000)))*time.Millisecond, halt).Stop()
	wasStopped := func() bool { mu.Lock(); defer mu.Unlock(); return stopped }

	rows, err := conn.QueryContext(context.Background(), sqlText, args...)
	if err != nil {
		if wasStopped() && isInterrupt(err) {
			return nil, cancelledMySQL()
		}
		return nil, m.mapError(err)
	}
	cts, err := rows.ColumnTypes()
	if err != nil {
		_ = rows.Close()
		return nil, m.mapError(err)
	}
	cols, err := mysqlColumns(cts)
	if err != nil {
		_ = rows.Close()
		return nil, err
	}
	out := &result{Columns: cols, Rows: [][]any{}}
	vals := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	cut := false
	for rows.Next() {
		if maxRows >= 0 && len(out.Rows) == maxRows {
			// The row past the limit: stop the statement, so that closing the rows does not read the rest.
			cut = true
			st.stop()
			break
		}
		if err := rows.Scan(ptrs...); err != nil {
			_ = rows.Close()
			return nil, m.mapError(err)
		}
		row := make([]any, len(cols))
		for i, v := range vals {
			row[i] = mysqlWire(v, cols[i])
		}
		out.Rows = append(out.Rows, row)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil && !(cut && isInterrupt(err)) {
		if wasStopped() && isInterrupt(err) {
			return nil, cancelledMySQL()
		}
		return nil, m.mapError(err)
	}
	out.Truncated = cut
	return out, nil
}

// describe gives a query's columns from the same query with LIMIT 0, which MySQL answers without reading a row.
// Preparing the statement first, which runs nothing, gives the number of its ? parameters, and each is bound to
// NULL. The query then runs on a read-only session like every other, so a statement that is not a query fails to
// parse. The closing parenthesis is on a line of its own, so that a trailing -- comment cannot hide it.
func (m *mysqlDB) describe(ctx context.Context, sqlText string) ([]column, error) {
	text := strings.TrimRight(strings.TrimSpace(sqlText), ";")
	n, err := m.parameterCount(ctx, text)
	if err != nil {
		return nil, m.mapError(err)
	}
	r, err := m.read(ctx, "("+text+"\n) LIMIT 0", make([]any, n), 0, describeMs, false)
	if err != nil {
		if de, ok := err.(*dbError); ok && de.Code == "TIMEOUT" {
			return nil, &dbError{Code: "OTHER", Message: fmt.Sprintf("MySQL had to run part of the statement to describe it, such as a WITH clause it materializes, and it was stopped after %d ms", describeMs)}
		}
		return nil, err
	}
	return r.Columns, nil
}

// parameterCount prepares a statement on the server, which parses it and runs nothing, and gives its number of ?
// parameters.
func (m *mysqlDB) parameterCount(ctx context.Context, text string) (int, error) {
	conn, err := m.pool.Conn(ctx)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	n := 0
	err = conn.Raw(func(dc any) error {
		pc, ok := dc.(driver.ConnPrepareContext)
		if !ok {
			return errors.New("the MySQL driver cannot prepare a statement")
		}
		st, err := pc.PrepareContext(ctx, text)
		if err != nil {
			return err
		}
		n = st.NumInput()
		return st.Close()
	})
	return n, err
}

var treeRows = regexp.MustCompile(`rows=([0-9.e+]+)`)

// explain returns MySQL's plan tree as text, and the estimate of its top node.
func (m *mysqlDB) explain(ctx context.Context, sqlText string, params []any) (map[string]any, error) {
	r, err := m.read(ctx, "EXPLAIN FORMAT=TREE "+sqlText, params, -1, capMs, false)
	if err != nil {
		return nil, err
	}
	plan := ""
	if len(r.Rows) > 0 {
		plan = fmt.Sprint(r.Rows[0][0])
	}
	var estimated any
	if mm := treeRows.FindStringSubmatch(plan); mm != nil {
		if f, err := strconv.ParseFloat(mm[1], 64); err == nil {
			estimated = math.Round(f)
		}
	}
	return map[string]any{"estimatedRows": estimated, "plan": plan}, nil
}

// refusal: MySQL has no statement that streams data instead of rows on this connection.
func (m *mysqlDB) refusal(string) *dbError { return nil }

// The MySQL error numbers of each contract code.
var mysqlCodes = map[uint16]string{
	1054: "UNKNOWN_COLUMN",
	1146: "UNKNOWN_TABLE", 1051: "UNKNOWN_TABLE", 1109: "UNKNOWN_TABLE",
	1064: "SYNTAX", 1149: "SYNTAX",
	1792: "READ_ONLY", 1290: "READ_ONLY", 1836: "READ_ONLY",
	1044: "DENIED", 1045: "DENIED", 1142: "DENIED", 1143: "DENIED", 1227: "DENIED", 1370: "DENIED",
	1317: "TIMEOUT", 3024: "TIMEOUT",
	1264: "TYPE", 1265: "TYPE", 1292: "TYPE", 1366: "TYPE", 1406: "TYPE", 1411: "TYPE", 1525: "TYPE", 1690: "TYPE",
}

func (m *mysqlDB) mapError(err error) *dbError {
	var de *dbError
	if errors.As(err, &de) {
		return de
	}
	var me *mysqldriver.MySQLError
	if !errors.As(err, &me) {
		return &dbError{Code: "OTHER", Message: err.Error()}
	}
	code, ok := mysqlCodes[me.Number]
	if !ok {
		code = "OTHER"
	}
	return &dbError{Code: code, Sqlstate: string(me.SQLState[:]), Message: me.Message}
}

func isInterrupt(err error) bool {
	var me *mysqldriver.MySQLError
	return errors.As(err, &me) && (me.Number == 1317 || me.Number == 3024)
}

func cancelledMySQL() error {
	return &dbError{Code: "TIMEOUT", Sqlstate: "70100", Message: "Query execution was interrupted"}
}

// catalog answers the catalog tool, in the contract's row shapes. A schema is a MySQL database.
func (m *mysqlDB) catalog(ctx context.Context, kind string, schema *string, table string) (any, error) {
	all := func(q string, params ...any) ([][]any, error) {
		r, err := m.read(ctx, q, params, -1, capMs, false)
		if err != nil {
			return nil, err
		}
		return r.Rows, nil
	}
	const system = "('mysql', 'sys', 'information_schema', 'performance_schema')"
	switch kind {
	case "schemas":
		rows, err := all("SELECT SCHEMA_NAME AS s, SCHEMA_NAME = DATABASE() AS d FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN " + system + " ORDER BY 1")
		if err != nil {
			return nil, err
		}
		out := []map[string]any{}
		for _, r := range rows {
			out = append(out, map[string]any{"schema": r[0], "default": r[1] == int64(1)})
		}
		return out, nil
	case "tables":
		var s any
		if schema != nil {
			s = *schema
		}
		rows, err := all(`SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, TABLE_TYPE AS k, TABLE_ROWS AS n FROM information_schema.TABLES
			WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) ORDER BY 2`, s)
		if err != nil {
			return nil, err
		}
		out := []map[string]any{}
		for _, r := range rows {
			k := "table"
			if r[2] == "VIEW" {
				k = "view"
			}
			out = append(out, map[string]any{"schema": r[0], "name": r[1], "kind": k, "rows": r[3]})
		}
		return out, nil
	case "keys":
		return m.keys(all, table)
	case "columns":
		s, t := splitName(table)
		rows, err := all(`SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, COLUMN_NAME AS c, ORDINAL_POSITION AS p, DATA_TYPE AS dt,
			COLUMN_TYPE AS ct, NUMERIC_SCALE AS sc, IS_NULLABLE AS nl, COLUMN_DEFAULT AS df, COLUMN_KEY AS ck
			FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
			ORDER BY ORDINAL_POSITION`, s, t)
		if err != nil {
			return nil, err
		}
		out := []map[string]any{}
		for _, r := range rows {
			typ := portable(fmt.Sprint(r[4]))
			var scale any
			if typ == "decimal" {
				scale = r[6]
			}
			out = append(out, map[string]any{
				"schema": r[0], "table": r[1], "name": r[2], "position": r[3], "type": typ, "nativeType": r[5],
				"scale": scale, "nullable": r[7] == "YES", "default": r[8], "primaryKey": r[9] == "PRI",
			})
		}
		return out, nil
	}
	return nil, &dbError{Code: "OTHER", Message: fmt.Sprintf("catalog kind %q: use schemas, tables, columns or keys", kind)}
}

func (m *mysqlDB) keys(all func(string, ...any) ([][]any, error), table string) ([]map[string]any, error) {
	s, t := splitName(table)
	rows, err := all(`SELECT tc.TABLE_SCHEMA AS s, tc.TABLE_NAME AS t, tc.CONSTRAINT_TYPE AS k, tc.CONSTRAINT_NAME AS cn,
		k.REFERENCED_TABLE_SCHEMA AS rs, k.REFERENCED_TABLE_NAME AS rt, k.COLUMN_NAME AS c, k.REFERENCED_COLUMN_NAME AS rc
		FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.KEY_COLUMN_USAGE k
		  ON k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME AND k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
		WHERE tc.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND tc.TABLE_NAME = ?
		  AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
		ORDER BY FIELD(tc.CONSTRAINT_TYPE, 'UNIQUE', 'PRIMARY KEY', 'FOREIGN KEY'), tc.CONSTRAINT_NAME, k.ORDINAL_POSITION`, s, t)
	if err != nil {
		return nil, err
	}
	kinds := map[any]string{"PRIMARY KEY": "primary", "FOREIGN KEY": "foreign", "UNIQUE": "unique"}
	out := []map[string]any{}
	var cur map[string]any
	for _, r := range rows {
		if cur == nil || cur["name"] != r[3] {
			var ref any
			if r[2] == "FOREIGN KEY" {
				ref = map[string]any{"schema": r[4], "table": r[5], "columns": []any{}}
			}
			cur = map[string]any{"schema": r[0], "table": r[1], "kind": kinds[r[2]], "name": r[3], "columns": []any{}, "references": ref}
			out = append(out, cur)
		}
		cur["columns"] = append(cur["columns"].([]any), r[6])
		if ref, ok := cur["references"].(map[string]any); ok {
			ref["columns"] = append(ref["columns"].([]any), r[7])
		}
	}
	return out, nil
}
