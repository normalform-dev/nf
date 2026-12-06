// Everything the sidecar knows about PostgreSQL: the dialect card, the identity, the catalog, the SQLSTATE mapping
// and the conversion of values to the wire values of spec/adapter.d.ts. It follows nf's native PostgreSQL adapter
// (src/adapters/postgres/index.ts), so that a source reads the same through Toolbox as through that adapter.
//
// Each statement runs alone on one connection that Toolbox opened, inside a READ ONLY transaction that is always
// rolled back, with a statement timeout set in it. Parameters travel as text with no declared type, so the server
// infers each one's type as it does for node-postgres, and results arrive as PostgreSQL's text, which this file
// converts. The SET LOCAL settings fix that text (UTC, ISO dates, hex bytea); the rollback undoes them.
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// dbError is the contract's AdapterError.
type dbError struct {
	Code       string   `json:"code"`
	Sqlstate   string   `json:"sqlstate,omitempty"`
	Message    string   `json:"message"`
	Position   int      `json:"position,omitempty"`
	Candidates []string `json:"candidates,omitempty"`
}

func (e *dbError) Error() string { return e.Message }

type origin struct {
	Schema string `json:"schema"`
	Table  string `json:"table"`
	Column string `json:"column"`
}

// column is the contract's Column.
type column struct {
	Name       string  `json:"name"`
	Type       string  `json:"type"`
	NativeType string  `json:"nativeType"`
	Scale      *int    `json:"scale,omitempty"`
	Origin     *origin `json:"origin,omitempty"`
}

// result is what execute returns: rows as arrays in column order.
type result struct {
	Columns   []column `json:"columns"`
	Rows      [][]any  `json:"rows"`
	Truncated bool     `json:"truncated"`
}

// The portable type and native name of each type OID that is not "unknown", as the native adapter maps them.
var oidTypes = map[uint32][2]string{
	16: {"boolean", "boolean"}, 20: {"integer", "bigint"}, 21: {"integer", "smallint"}, 23: {"integer", "integer"},
	26: {"integer", "oid"}, 700: {"float", "real"}, 701: {"float", "double precision"}, 1700: {"decimal", "numeric"},
	25: {"text", "text"}, 1043: {"text", "character varying"}, 1042: {"text", "character"}, 19: {"text", "name"},
	18: {"text", "char"}, 1082: {"date", "date"}, 1114: {"timestamp", "timestamp without time zone"},
	1184: {"timestamp", "timestamp with time zone"}, 114: {"json", "json"}, 3802: {"json", "jsonb"},
	17: {"bytes", "bytea"}, 2950: {"text", "uuid"},
}

func columnOf(name string, oid uint32, typmod int32) column {
	t, ok := oidTypes[oid]
	if !ok {
		t = [2]string{"unknown", fmt.Sprintf("oid %d", oid)}
	}
	c := column{Name: name, Type: t[0], NativeType: t[1]}
	if oid == 1700 && typmod >= 4 {
		s := int((typmod - 4) & 0xffff)
		c.Scale = &s
	}
	return c
}

type postgresDB struct {
	// Each statement takes its own connection from the pool Toolbox opened, so a run's parallel statements run at once.
	pool *pgxpool.Pool
	// mu guards tableColumns.
	mu sync.Mutex
	// The element type of each array type whose delimiter is a comma, read at sign-on.
	elementOf map[uint32]uint32
	// The columns of each table by OID, read the first time a result names it; nil for a relation that is not a table.
	tableColumns map[uint32]map[uint16]origin
	cardOf       map[string]any
	identityOf   map[string]any
}

func (p *postgresDB) card() map[string]any     { return p.cardOf }
func (p *postgresDB) identity() map[string]any { return p.identityOf }

// A COPY to STDOUT or from STDIN sends a data stream, not rows.
var copyStream = regexp.MustCompile(`(?is)^\s*copy\b.*\b(stdout|stdin)\b`)

// refusal refuses a COPY stream, as the native adapter does.
func (p *postgresDB) refusal(sql string) *dbError {
	if copyStream.MatchString(sql) {
		return &dbError{Code: "OTHER", Message: "COPY to STDOUT or from STDIN is not supported: its data does not arrive as rows. Read the rows with SELECT instead"}
	}
	return nil
}

func (p *postgresDB) mapError(err error) *dbError { return mapError(err).(*dbError) }

const capMs = 30_000

// openPostgres signs on to the pool Toolbox opened.
func openPostgres(ctx context.Context, pool *pgxpool.Pool) (*postgresDB, error) {
	p := &postgresDB{pool: pool, elementOf: map[uint32]uint32{}, tableColumns: map[uint32]map[uint16]origin{}}
	if err := p.signOn(ctx); err != nil {
		return nil, err
	}
	return p, nil
}

const identitySQL = `SELECT current_user AS u, r.rolsuper AS su, current_setting('server_version') AS v,
  current_setting('max_identifier_length')::int AS mil,
  pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER') AS sp,
  pg_has_role(current_user, 'pg_write_server_files', 'MEMBER') AS wf,
  pg_has_role(current_user, 'pg_read_server_files', 'MEMBER') AS rf,
  has_database_privilege(current_database(), 'CREATE') AS cs,
  EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(n.oid, 'CREATE')) AS ct,
  EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
            AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE')
                 OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE'))) AS wt
FROM pg_roles r WHERE r.rolname = current_user`

func (p *postgresDB) signOn(ctx context.Context) error {
	arrays, err := p.read(ctx, "SELECT typarray, oid FROM pg_type WHERE typarray <> 0 AND typdelim = ','", nil, -1, capMs, false)
	if err != nil {
		return err
	}
	for _, r := range arrays.Rows {
		p.elementOf[uint32(r[0].(int64))] = uint32(r[1].(int64))
	}
	who, err := p.read(ctx, identitySQL, nil, -1, capMs, false)
	if err != nil {
		return err
	}
	if len(who.Rows) != 1 {
		return errors.New("the signed-on role is not in pg_roles")
	}
	r := who.Rows[0]
	flag := func(i int) bool { b, _ := r[i].(bool); return b }
	var unsafe, writes []string
	if flag(1) {
		unsafe = append(unsafe, "superuser")
	}
	if flag(4) {
		unsafe = append(unsafe, "pg_execute_server_program")
	}
	if flag(5) {
		unsafe = append(unsafe, "pg_write_server_files")
	}
	if flag(6) {
		unsafe = append(unsafe, "pg_read_server_files")
	}
	if flag(9) {
		writes = append(writes, "INSERT, UPDATE, DELETE or TRUNCATE on a table")
	}
	if flag(8) {
		writes = append(writes, "CREATE in a schema")
	}
	if flag(7) {
		writes = append(writes, "CREATE on the database")
	}
	p.identityOf = map[string]any{
		"user":     r[0],
		"safe":     len(unsafe) == 0,
		"canWrite": len(writes) > 0 || len(unsafe) > 0,
		"reasons":  append(append([]string{}, unsafe...), writes...),
	}
	p.cardOf = postgresCard(fmt.Sprint(r[2]), r[3])
	return nil
}

// postgresCard is the dialect card. Its guard is empty: on a Toolbox source the identity and the source's block
// list in nf.yaml decide what may run (docs/design/toolbox-sources.md). The exposing lists are the native adapter's,
// because a source with restricted columns needs them.
func postgresCard(version string, maxBytes any) map[string]any {
	return map[string]any{
		"contract":   "1.1",
		"engine":     "postgresql",
		"version":    version,
		"level":      2,
		"parameters": map[string]any{"style": "numbered"},
		"identifiers": map[string]any{
			"quote": `"`, "unquotedFold": "lower", "maxBytes": maxBytes,
		},
		"limit":   "limit",
		"catalog": "pg_catalog and information_schema",
		"features": map[string]any{
			"describe": true, "describeExpressionTypes": true, "exactDecimal": true, "rowEstimate": true,
			"returning": true, "readOnly": "transaction", "concurrentStatements": false, "columnOrigin": true,
		},
		"guard": map[string]any{"sideEffectRoutines": []string{}, "sessionStatements": []string{}},
		"exposing": map[string]any{
			"routines": []string{
				"query_to_xml", "query_to_xmlschema", "query_to_xml_and_xmlschema", "cursor_to_xml", "cursor_to_xmlschema",
				"table_to_xml", "table_to_xmlschema", "table_to_xml_and_xmlschema", "schema_to_xml", "schema_to_xmlschema",
				"schema_to_xml_and_xmlschema", "database_to_xml", "database_to_xmlschema", "database_to_xml_and_xmlschema",
				"ts_stat", "ts_rewrite", "crosstab", "crosstab2", "crosstab3", "crosstab4", "connectby", "dblink",
				"dblink_exec", "dblink_open", "dblink_fetch", "dblink_send_query", "dblink_get_result",
				"dblink_build_sql_insert", "dblink_build_sql_update", "dblink_build_sql_delete", "row_to_json",
				"to_json", "to_jsonb", "hstore", "json_agg", "jsonb_agg", "json_object_agg", "jsonb_object_agg",
				"array_agg", "string_agg", "xmlagg",
			},
			"relations":  []string{"pg_stats", "pg_stats_ext", "pg_stats_ext_exprs", "pg_statistic", "pg_statistic_ext_data"},
			"statements": []string{"EXECUTE", "DO"},
		},
		"notes": []string{
			"This is PostgreSQL through an MCP Toolbox source. The Toolbox file decides the connection and the identity; nf refuses no routine on its own, so what may run is what the identity may do, less the source's block list in nf.yaml.",
			"Unquoted names fold to lower case; a quoted name must match the stored case.",
			"A WITH clause can hold INSERT, UPDATE or DELETE. Only the read-only transaction refuses it.",
			"One statement per call: the extended protocol refuses text with several statements.",
			"numeric arrives as a string; bigint arrives as a string when it does not fit a JavaScript number.",
			"timestamptz arrives in UTC with a Z; timestamp without time zone arrives with no zone. Both keep PostgreSQL's fractional digits.",
			`A date or timestamp that PostgreSQL writes as infinity, -infinity or with BC arrives as PostgreSQL's own text, such as "0044-03-15 BC".`,
			`real and double precision NaN, Infinity and -Infinity arrive as the strings "NaN", "Infinity" and "-Infinity".`,
			"An array arrives as a JSON array (nested for more dimensions) whose elements follow the rules above; its column type is unknown.",
			`An array of box, or of any type whose array delimiter is not a comma, arrives as PostgreSQL's array text, such as "{(1,1),(0,0);(3,3),(2,2)}"; its column type is unknown.`,
		},
	}
}

// read runs one statement on the read path. maxRows < 0 reads every row. With origins, each column that is a plain
// reference to a table's column gets that column as its origin.
func (p *postgresDB) read(ctx context.Context, sql string, params []any, maxRows int, timeoutMs int, origins bool) (*result, error) {
	if ctx.Err() != nil {
		return nil, cancelledError()
	}
	conn, err := p.pool.Acquire(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil, cancelledError()
		}
		return nil, mapError(err)
	}
	defer conn.Release()
	pc := conn.Conn().PgConn()
	bg := context.Background()
	ms := max(1, min(timeoutMs, 24*3600*1000))
	begin := fmt.Sprintf("BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = %d; SET LOCAL TimeZone = 'UTC'; "+
		"SET LOCAL DateStyle = 'ISO, MDY'; SET LOCAL IntervalStyle = 'postgres'; SET LOCAL bytea_output = 'hex'; "+
		"SET LOCAL standard_conforming_strings = on; SET LOCAL extra_float_digits = 1", ms)
	if _, err := pc.Exec(bg, begin).ReadAll(); err != nil {
		return nil, mapError(err)
	}
	defer func() { _, _ = pc.Exec(bg, "ROLLBACK").ReadAll() }()

	values, err := textParams(params)
	if err != nil {
		return nil, err
	}

	// A cancel from nf (the MCP request's context) or a cut at maxRows sends PostgreSQL a cancel request. The
	// connection is not used again until that request has been sent, so it cannot stop a later statement.
	var cut, cancelled atomic.Bool
	sent := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		cancelled.Store(true)
		_ = pc.CancelRequest(bg)
		close(sent)
	})
	defer func() {
		if !stop() {
			<-sent
		}
	}()

	rr := pc.ExecParams(bg, sql, values, nil, nil, nil)
	var raw [][][]byte
	for rr.NextRow() {
		row := make([][]byte, len(rr.Values()))
		for i, v := range rr.Values() {
			if v != nil {
				row[i] = bytes.Clone(v)
			}
		}
		raw = append(raw, row)
		if maxRows >= 0 && len(raw) > maxRows {
			cut.Store(true)
			_ = pc.CancelRequest(bg)
			break
		}
	}
	// The field descriptions are valid only until the result is closed, so they are copied first.
	fields := slices.Clone(rr.FieldDescriptions())
	_, err = rr.Close()
	if err != nil && !(cut.Load() && isCancel(err)) {
		if cancelled.Load() && isCancel(err) {
			return nil, cancelledError()
		}
		return nil, mapError(err)
	}

	cols, err := p.columnsOf(fields)
	if err != nil {
		return nil, err
	}
	truncated := maxRows >= 0 && len(raw) > maxRows
	if truncated {
		raw = raw[:maxRows]
	}
	convert := p.convertersOf(fields, cols)
	out := &result{Columns: cols, Rows: make([][]any, len(raw)), Truncated: truncated}
	for i, r := range raw {
		row := make([]any, len(r))
		for j, v := range r {
			row[j] = convert[j](v)
		}
		out.Rows[i] = row
	}
	if origins {
		// A cut cancels the statement, which aborts the transaction, so the origins are read in a new one.
		if cut.Load() {
			if _, err := pc.Exec(bg, "ROLLBACK; BEGIN TRANSACTION READ ONLY").ReadAll(); err != nil {
				return nil, mapError(err)
			}
		}
		if err := p.addOrigins(pc, fields, out.Columns); err != nil {
			return nil, mapError(err)
		}
	}
	return out, nil
}

// describe prepares a statement without running it.
func (p *postgresDB) describe(ctx context.Context, sql string) ([]column, error) {
	conn, err := p.pool.Acquire(ctx)
	if err != nil {
		return nil, mapError(err)
	}
	defer conn.Release()
	sd, err := conn.Conn().PgConn().Prepare(ctx, "", sql, nil)
	if err != nil {
		return nil, mapError(err)
	}
	return p.columnsOf(sd.Fields)
}

// explain returns the optimizer's estimate and its plan as JSON text.
func (p *postgresDB) explain(ctx context.Context, sql string, params []any) (map[string]any, error) {
	r, err := p.read(ctx, "EXPLAIN (FORMAT JSON) "+sql, params, 1, capMs, false)
	if err != nil {
		return nil, err
	}
	var plan any
	// The plan keeps PostgreSQL's own key order, as the native adapter's does, so its text is compacted, not re-encoded.
	var text bytes.Buffer
	if len(r.Rows) > 0 {
		if raw, ok := r.Rows[0][0].(json.RawMessage); ok {
			_ = json.Unmarshal(raw, &plan)
			_ = json.Compact(&text, raw)
		}
	}
	var estimated any
	if list, ok := plan.([]any); ok && len(list) > 0 {
		if top, ok := list[0].(map[string]any); ok {
			if node, ok := top["Plan"].(map[string]any); ok {
				if n, ok := node["Plan Rows"].(float64); ok {
					estimated = n
				}
			}
		}
	}
	return map[string]any{"estimatedRows": estimated, "plan": text.String()}, nil
}

func (p *postgresDB) columnsOf(fields []pgconn.FieldDescription) ([]column, error) {
	seen := map[string]bool{}
	cols := make([]column, len(fields))
	for i, f := range fields {
		if seen[f.Name] {
			return nil, &dbError{Code: "OTHER", Message: fmt.Sprintf("the result has more than one column named %s: give each column a distinct alias (expr AS name)", f.Name)}
		}
		seen[f.Name] = true
		cols[i] = columnOf(f.Name, f.DataTypeOID, f.TypeModifier)
	}
	return cols, nil
}

// addOrigins fills each column's origin from the row description, on the connection that ran the statement.
func (p *postgresDB) addOrigins(pc *pgconn.PgConn, fields []pgconn.FieldDescription, cols []column) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	var missing []string
	for _, f := range fields {
		if f.TableOID == 0 {
			continue
		}
		if _, ok := p.tableColumns[f.TableOID]; !ok {
			p.tableColumns[f.TableOID] = nil
			missing = append(missing, strconv.FormatUint(uint64(f.TableOID), 10))
		}
	}
	if len(missing) > 0 {
		rr := pc.ExecParams(context.Background(),
			`SELECT c.oid, n.nspname, c.relname, c.relkind, a.attnum, a.attname
			 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			 LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			 WHERE c.oid = ANY($1::oid[])`,
			[][]byte{[]byte("{" + strings.Join(missing, ",") + "}")}, nil, nil, nil)
		for rr.NextRow() {
			v := rr.Values()
			// Ordinary, partitioned and foreign tables. A view's column is not a stored column of a table.
			kind := string(v[3])
			if (kind != "r" && kind != "p" && kind != "f") || v[4] == nil {
				continue
			}
			oid, _ := strconv.ParseUint(string(v[0]), 10, 32)
			attnum, _ := strconv.ParseUint(string(v[4]), 10, 16)
			m := p.tableColumns[uint32(oid)]
			if m == nil {
				m = map[uint16]origin{}
				p.tableColumns[uint32(oid)] = m
			}
			m[uint16(attnum)] = origin{Schema: string(v[1]), Table: string(v[2]), Column: string(v[5])}
		}
		if _, err := rr.Close(); err != nil {
			return err
		}
	}
	for i, f := range fields {
		// Column number 0 is a whole row, which has no origin.
		if f.TableAttributeNumber == 0 {
			continue
		}
		if o, ok := p.tableColumns[f.TableOID][f.TableAttributeNumber]; ok {
			o := o
			cols[i].Origin = &o
		}
	}
	return nil
}

func (p *postgresDB) convertersOf(fields []pgconn.FieldDescription, cols []column) []func([]byte) any {
	out := make([]func([]byte) any, len(fields))
	for i, f := range fields {
		elem, isArray := p.elementOf[f.DataTypeOID]
		if !isArray {
			c := cols[i]
			out[i] = func(v []byte) any { return wire(v, c) }
			continue
		}
		// An array column's type modifier is its element's, so numeric(10,2)[] keeps its scale.
		ecol := columnOf(f.Name, elem, f.TypeModifier)
		out[i] = func(v []byte) any {
			if v == nil {
				return nil
			}
			parsed, ok := parseArray(string(v), func(s string) any { return wire([]byte(s), ecol) })
			if !ok {
				return string(v)
			}
			return parsed
		}
	}
	return out
}

const maxSafe = 1<<53 - 1

var timestampText = regexp.MustCompile(`^(\d{4,}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)(\+00(?::00)?)?$`)

// wire converts PostgreSQL's text for one value to its wire value (spec/adapter.d.ts).
func wire(v []byte, c column) any {
	if v == nil {
		return nil
	}
	s := string(v)
	switch c.Type {
	case "integer":
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || n > maxSafe || n < -maxSafe {
			return s
		}
		return n
	case "decimal", "date", "text":
		return s
	case "float":
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return s
		}
		return f
	case "boolean":
		return s == "t"
	case "timestamp":
		m := timestampText.FindStringSubmatch(s)
		if m == nil {
			return s
		}
		z := ""
		if m[3] != "" {
			z = "Z"
		}
		return m[1] + "T" + m[2] + z
	case "json":
		return json.RawMessage(bytes.Clone(v))
	case "bytes":
		if b, err := hex.DecodeString(strings.TrimPrefix(s, `\x`)); err == nil {
			return base64.StdEncoding.EncodeToString(b)
		}
		return s
	}
	return s
}

// parseArray reads PostgreSQL's array text, nested for more dimensions, giving NULL as nil and each other element
// to elem. It returns false for text it does not understand, which then arrives as it is.
func parseArray(s string, elem func(string) any) (any, bool) {
	// A lower bound other than 1 is written before the value, as "[0:1]={1,2}".
	if strings.HasPrefix(s, "[") {
		i := strings.Index(s, "=")
		if i < 0 {
			return nil, false
		}
		s = s[i+1:]
	}
	pos := 0
	var parse func() (any, bool)
	parse = func() (any, bool) {
		if pos >= len(s) || s[pos] != '{' {
			return nil, false
		}
		pos++
		out := []any{}
		if pos < len(s) && s[pos] == '}' {
			pos++
			return out, true
		}
		for {
			if pos >= len(s) {
				return nil, false
			}
			switch {
			case s[pos] == '{':
				sub, ok := parse()
				if !ok {
					return nil, false
				}
				out = append(out, sub)
			case s[pos] == '"':
				pos++
				var b strings.Builder
				for pos < len(s) && s[pos] != '"' {
					if s[pos] == '\\' && pos+1 < len(s) {
						pos++
					}
					b.WriteByte(s[pos])
					pos++
				}
				if pos >= len(s) {
					return nil, false
				}
				pos++
				out = append(out, elem(b.String()))
			default:
				start := pos
				for pos < len(s) && s[pos] != ',' && s[pos] != '}' {
					pos++
				}
				tok := strings.TrimSpace(s[start:pos])
				if tok == "NULL" {
					out = append(out, nil)
				} else {
					out = append(out, elem(tok))
				}
			}
			if pos >= len(s) {
				return nil, false
			}
			if s[pos] == ',' {
				pos++
				continue
			}
			if s[pos] == '}' {
				pos++
				return out, true
			}
			return nil, false
		}
	}
	v, ok := parse()
	if !ok || pos != len(s) {
		return nil, false
	}
	return v, true
}

// textParams turns the script's parameters into PostgreSQL text, as node-postgres does: a number or a boolean as
// its text, an array as an array literal, an object as JSON, null as NULL.
func textParams(params []any) ([][]byte, error) {
	out := make([][]byte, len(params))
	for i, v := range params {
		if v == nil {
			continue
		}
		s, err := paramText(v)
		if err != nil {
			return nil, &dbError{Code: "TYPE", Message: fmt.Sprintf("parameter $%d: %v", i+1, err)}
		}
		out[i] = []byte(s)
	}
	return out, nil
}

func paramText(v any) (string, error) {
	switch x := v.(type) {
	case string:
		return x, nil
	case bool:
		return strconv.FormatBool(x), nil
	case json.Number:
		return x.String(), nil
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64), nil
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e == nil {
				parts[i] = "NULL"
				continue
			}
			if _, nested := e.([]any); nested {
				s, err := paramText(e)
				if err != nil {
					return "", err
				}
				parts[i] = s
				continue
			}
			s, err := paramText(e)
			if err != nil {
				return "", err
			}
			parts[i] = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	default:
		b, err := json.Marshal(x)
		if err != nil {
			return "", err
		}
		return string(b), nil
	}
}

var hintColumn = regexp.MustCompile(`Perhaps you meant to reference the column "([^"]+)"`)

// mapError maps a PostgreSQL error to the contract's shape.
func mapError(err error) error {
	var de *dbError
	if errors.As(err, &de) {
		return de
	}
	var pe *pgconn.PgError
	if !errors.As(err, &pe) {
		return &dbError{Code: "OTHER", Message: err.Error()}
	}
	s := pe.Code
	code := "OTHER"
	switch {
	case s == "42703":
		code = "UNKNOWN_COLUMN"
	case s == "42P01":
		code = "UNKNOWN_TABLE"
	case s == "42601" || s == "42P02":
		code = "SYNTAX"
	case s == "25006":
		code = "READ_ONLY"
	case s == "42501":
		code = "DENIED"
	case s == "57014":
		code = "TIMEOUT"
	case s == "42804" || s == "42883" || s == "42P18" || strings.HasPrefix(s, "22"):
		code = "TYPE"
	}
	out := &dbError{Code: code, Sqlstate: s, Message: pe.Message, Position: int(pe.Position)}
	if m := hintColumn.FindStringSubmatch(pe.Hint); m != nil {
		out.Candidates = []string{m[1]}
	}
	return out
}

func isCancel(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "57014"
}

func cancelledError() error {
	return &dbError{Code: "TIMEOUT", Sqlstate: "57014", Message: "canceling statement due to user request"}
}

// splitName gives a schema and a table from "table" or "schema.table"; no schema means the current schema.
func splitName(table string) (any, string) {
	if i := strings.Index(table, "."); i >= 0 {
		return table[:i], table[i+1:]
	}
	return nil, table
}

// catalog answers the catalog tool, in the contract's row shapes.
func (p *postgresDB) catalog(ctx context.Context, kind string, schema *string, table string) (any, error) {
	all := func(sql string, params ...any) ([][]any, error) {
		r, err := p.read(ctx, sql, params, -1, capMs, false)
		if err != nil {
			return nil, err
		}
		return r.Rows, nil
	}
	switch kind {
	case "schemas":
		rows, err := all(`SELECT nspname, nspname = current_schema() FROM pg_namespace
			WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema' AND has_schema_privilege(oid, 'USAGE') ORDER BY 1`)
		if err != nil {
			return nil, err
		}
		out := []map[string]any{}
		for _, r := range rows {
			out = append(out, map[string]any{"schema": r[0], "default": r[1] == true})
		}
		return out, nil
	case "tables":
		var s any
		if schema != nil {
			s = *schema
		}
		rows, err := all(`SELECT n.nspname, c.relname, c.relkind, c.reltuples
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = COALESCE($1, current_schema()) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
			ORDER BY 2`, s)
		if err != nil {
			return nil, err
		}
		out := []map[string]any{}
		for _, r := range rows {
			k := "table"
			if r[2] == "v" || r[2] == "m" {
				k = "view"
			}
			var n any
			if f, ok := r[3].(float64); ok && f >= 0 {
				n = math.Round(f)
			}
			out = append(out, map[string]any{"schema": r[0], "name": r[1], "kind": k, "rows": n})
		}
		return out, nil
	case "keys":
		return p.keys(all, table)
	case "columns":
		keys, err := p.keys(all, table)
		if err != nil {
			return nil, err
		}
		pk := map[any]bool{}
		for _, k := range keys {
			if k["kind"] == "primary" {
				for _, c := range k["columns"].([]any) {
					pk[c] = true
				}
			}
		}
		s, t := splitName(table)
		rows, err := all(`SELECT n.nspname, c.relname, a.attname, a.attnum, a.atttypid, a.atttypmod,
			format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid)
			FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
			LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
			WHERE n.nspname = COALESCE($1, current_schema()) AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
			ORDER BY a.attnum`, s, t)
		if err != nil {
			return nil, err
		}
		out := []map[string]any{}
		for _, r := range rows {
			col := columnOf(r[2].(string), uint32(r[4].(int64)), int32(r[5].(int64)))
			var scale any
			if col.Scale != nil {
				scale = *col.Scale
			}
			out = append(out, map[string]any{
				"schema": r[0], "table": r[1], "name": r[2], "position": r[3], "type": col.Type,
				"nativeType": r[6], "scale": scale, "nullable": r[7] == true, "default": r[8], "primaryKey": pk[r[2]],
			})
		}
		return out, nil
	}
	return nil, &dbError{Code: "OTHER", Message: fmt.Sprintf("catalog kind %q: use schemas, tables, columns or keys", kind)}
}

func (p *postgresDB) keys(all func(string, ...any) ([][]any, error), table string) ([]map[string]any, error) {
	s, t := splitName(table)
	rows, err := all(`SELECT n.nspname AS s, c.relname AS t, con.contype AS k, con.conname AS cn, fn.nspname AS rs, fc.relname AS rt,
		(SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(con.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum) AS cols,
		(SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(con.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = u.attnum) AS ref_cols
		FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
		LEFT JOIN pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
		WHERE n.nspname = COALESCE($1, current_schema()) AND c.relname = $2 AND con.contype IN ('p', 'f', 'u')
		ORDER BY con.contype DESC, con.conname`, s, t)
	if err != nil {
		return nil, err
	}
	kinds := map[any]string{"p": "primary", "f": "foreign", "u": "unique"}
	list := func(v any) []any {
		if l, ok := v.([]any); ok {
			return l
		}
		return []any{}
	}
	out := []map[string]any{}
	for _, r := range rows {
		var ref any
		if r[2] == "f" {
			ref = map[string]any{"schema": r[4], "table": r[5], "columns": list(r[7])}
		}
		out = append(out, map[string]any{
			"schema": r[0], "table": r[1], "kind": kinds[r[2]], "name": r[3], "columns": list(r[6]), "references": ref,
		})
	}
	return out, nil
}
