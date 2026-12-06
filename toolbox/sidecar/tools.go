// The MCP tools the sidecar offers: nf's four query tools, whose schemas spec/toolbox-protocol.md fixes, and the
// Toolbox tools attached to the source, which Toolbox's own tool code runs.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"

	"github.com/googleapis/mcp-toolbox/internal/sources"
	"github.com/googleapis/mcp-toolbox/internal/tools"
	"github.com/googleapis/mcp-toolbox/internal/util/parameters"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	// The tool types register themselves with Toolbox's tool registry. The Postgres tool types:
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgresdatabaseoverview"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgresexecutesql"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgresgetcolumncardinality"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistactivequeries"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistavailableextensions"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistdatabasestats"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistindexes"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistinstalledextensions"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistlocks"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistpgsettings"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistpublicationtables"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistquerystats"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistroles"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistschemas"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistsequences"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgresliststoredprocedure"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslisttables"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslisttablespaces"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslisttablestats"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslisttriggers"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslistviews"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgreslongrunningtransactions"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgresreplicationstats"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/postgres/postgressql"

	// The MySQL tool types.
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqlexecutesql"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqlgetqueryplan"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqllistactivequeries"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqllistalllocks"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqllisttablefragmentation"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqllisttables"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqllisttablesmissinguniqueindexes"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqllisttablestats"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqlshowquerystats"
	_ "github.com/googleapis/mcp-toolbox/internal/tools/mysql/mysqlsql"
)

// The names of the query tools, which an attached tool may not take.
var queryTools = map[string]bool{"execute": true, "describe": true, "explain": true, "catalog": true}

func schema(props map[string]any, required ...string) map[string]any {
	return map[string]any{"type": "object", "properties": props, "required": required}
}

var (
	sqlProp    = map[string]any{"type": "string", "description": "One SQL statement, with parameters in the style of the card's parameters.style."}
	paramsProp = map[string]any{"type": "array", "description": "The parameters' values, in order."}
	objectOut  = map[string]any{"type": "object"}
)

// errorResult reports a database error as a tool result with isError set and the contract's error shape.
func errorResult(e engine, err error) *mcp.CallToolResult {
	de := e.mapError(err)
	return &mcp.CallToolResult{
		IsError:           true,
		StructuredContent: de,
		Content:           []mcp.Content{&mcp.TextContent{Text: de.Code + ": " + de.Message}},
	}
}

func okResult(v any, summary string) *mcp.CallToolResult {
	return &mcp.CallToolResult{StructuredContent: v, Content: []mcp.Content{&mcp.TextContent{Text: summary}}}
}

// args decodes a call's arguments, keeping numbers exact.
func args(req *mcp.CallToolRequest, into any) error {
	d := json.NewDecoder(bytes.NewReader(req.Params.Arguments))
	d.UseNumber()
	return d.Decode(into)
}

func addQueryTools(s *mcp.Server, e engine) {
	s.AddTool(&mcp.Tool{
		Name:        "execute",
		Description: "Run one statement on the read path, in a read-only transaction that is rolled back. Returns typed columns, rows as arrays in column order, and whether the rows were cut at maxRows.",
		InputSchema: schema(map[string]any{
			"sql":       sqlProp,
			"params":    paramsProp,
			"maxRows":   map[string]any{"type": []string{"integer", "null"}, "description": "At most this many rows; null for all."},
			"timeoutMs": map[string]any{"type": "integer", "description": "The statement's deadline in milliseconds."},
		}, "sql"),
		OutputSchema: objectOut,
	}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		var a struct {
			SQL       string       `json:"sql"`
			Params    []any        `json:"params"`
			MaxRows   *json.Number `json:"maxRows"`
			TimeoutMs *json.Number `json:"timeoutMs"`
		}
		if err := args(req, &a); err != nil {
			return nil, err
		}
		maxRows, timeout := -1, int64(capMs)
		if a.MaxRows != nil {
			n, _ := a.MaxRows.Int64()
			maxRows = int(n)
		}
		if a.TimeoutMs != nil {
			timeout, _ = a.TimeoutMs.Int64()
		}
		if de := e.refusal(a.SQL); de != nil {
			return errorResult(e, de), nil
		}
		r, err := e.read(ctx, a.SQL, a.Params, maxRows, int(timeout), true)
		if err != nil {
			return errorResult(e, err), nil
		}
		return okResult(r, fmt.Sprintf("%d rows", len(r.Rows))), nil
	})

	s.AddTool(&mcp.Tool{
		Name:         "describe",
		Description:  "The columns of a statement, without running it.",
		InputSchema:  schema(map[string]any{"sql": sqlProp}, "sql"),
		OutputSchema: objectOut,
	}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		var a struct {
			SQL string `json:"sql"`
		}
		if err := args(req, &a); err != nil {
			return nil, err
		}
		cols, err := e.describe(ctx, a.SQL)
		if err != nil {
			return errorResult(e, err), nil
		}
		return okResult(map[string]any{"columns": cols}, fmt.Sprintf("%d columns", len(cols))), nil
	})

	s.AddTool(&mcp.Tool{
		Name:         "explain",
		Description:  "The optimizer's estimate of a statement's rows, and its plan, without running it.",
		InputSchema:  schema(map[string]any{"sql": sqlProp, "params": paramsProp}, "sql"),
		OutputSchema: objectOut,
	}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		var a struct {
			SQL    string `json:"sql"`
			Params []any  `json:"params"`
		}
		if err := args(req, &a); err != nil {
			return nil, err
		}
		r, err := e.explain(ctx, a.SQL, a.Params)
		if err != nil {
			return errorResult(e, err), nil
		}
		return okResult(r, "plan"), nil
	})

	s.AddTool(&mcp.Tool{
		Name:        "catalog",
		Description: "The catalog: schemas, the tables of a schema, or the columns or keys of a table.",
		InputSchema: schema(map[string]any{
			"kind":   map[string]any{"type": "string", "enum": []string{"schemas", "tables", "columns", "keys"}},
			"schema": map[string]any{"type": "string", "description": "For tables: the schema; the current schema when absent."},
			"table":  map[string]any{"type": "string", "description": "For columns and keys: table or schema.table."},
		}, "kind"),
		OutputSchema: objectOut,
	}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		var a struct {
			Kind   string  `json:"kind"`
			Schema *string `json:"schema"`
			Table  string  `json:"table"`
		}
		if err := args(req, &a); err != nil {
			return nil, err
		}
		rows, err := e.catalog(ctx, a.Kind, a.Schema, a.Table)
		if err != nil {
			return errorResult(e, err), nil
		}
		return okResult(map[string]any{"rows": rows}, a.Kind), nil
	})
}

// attachedTool is a Toolbox tool of the source, ready to run.
type attachedTool struct {
	tool   tools.Tool
	params parameters.Parameters
	schema map[string]any
}

// loadTools decodes and initialises the tools whose source is the served source, with Toolbox's own code. A tool
// that needs an authService or an embedding model is left out, and so is a tool of a type this sidecar does not
// register; each is named in the warnings, which nf puts in the envelope.
func loadTools(ctx context.Context, docs []map[string]any, sourceName string, src sources.Source) ([]attachedTool, []string, error) {
	var out []attachedTool
	warnings := []string{}
	for _, d := range docs {
		if d["kind"] != "tool" || d["source"] != sourceName {
			continue
		}
		name, _ := d["name"].(string)
		typ, _ := d["type"].(string)
		if queryTools[name] {
			return nil, nil, fmt.Errorf("tool %s has the name of one of nf's query tools (execute, describe, explain, catalog): rename it", name)
		}
		cfg, err := tools.DecodeConfig(ctx, typ, name, decoderOf(d))
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("tool %s is left out: %v", name, err))
			continue
		}
		t, err := cfg.Initialize(ctx)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("tool %s is left out: %v", name, err))
			continue
		}
		if len(t.GetAuthRequired()) > 0 {
			warnings = append(warnings, fmt.Sprintf("tool %s is left out: it needs an authService, which nf's Toolbox sources do not support yet", name))
			continue
		}
		ps, err := t.GetParameters(src)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("tool %s is left out: %v", name, err))
			continue
		}
		skip := ""
		props := map[string]any{}
		required := []string{}
		for _, p := range ps {
			m, auth := p.McpManifest()
			if len(auth) > 0 {
				skip = "a parameter comes from an authService, which nf's Toolbox sources do not support yet"
				break
			}
			if p.GetEmbeddedBy() != "" {
				skip = "a parameter needs an embedding model, which nf's Toolbox sources do not support yet"
				break
			}
			if dv := p.GetDefault(); dv != nil {
				m.Default = dv
			}
			props[p.GetName()] = m
			if parameters.CheckParamRequired(p.GetRequired(), p.GetDefault()) {
				required = append(required, p.GetName())
			}
		}
		if skip != "" {
			warnings = append(warnings, fmt.Sprintf("tool %s is left out: %s", name, skip))
			continue
		}
		sort.Strings(required)
		out = append(out, attachedTool{tool: t, params: ps, schema: schema(props, required...)})
	}
	return out, warnings, nil
}

func addAttachedTool(ctx context.Context, s *mcp.Server, t attachedTool, src sources.Source, e engine) {
	s.AddTool(&mcp.Tool{
		Name:        t.tool.GetName(),
		Description: t.tool.GetDescription(),
		InputSchema: t.schema,
	}, func(callCtx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		data := map[string]any{}
		if len(req.Params.Arguments) > 0 {
			if err := json.Unmarshal(req.Params.Arguments, &data); err != nil {
				return nil, err
			}
		}
		values, err := parameters.ParseParams(t.params, data, nil)
		if err != nil {
			return &mcp.CallToolResult{IsError: true, StructuredContent: &dbError{Code: "TYPE", Message: err.Error()},
				Content: []mcp.Content{&mcp.TextContent{Text: err.Error()}}}, nil
		}
		res, terr := t.tool.Invoke(callCtx, src, values, "")
		if terr != nil {
			de := e.mapError(terr)
			if de.Code == "OTHER" {
				de.Message = terr.Error()
			}
			return &mcp.CallToolResult{IsError: true, StructuredContent: de,
				Content: []mcp.Content{&mcp.TextContent{Text: terr.Error()}}}, nil
		}
		b, err := json.Marshal(res)
		if err != nil {
			return nil, err
		}
		return &mcp.CallToolResult{
			StructuredContent: map[string]any{"result": json.RawMessage(b)},
			Content:           []mcp.Content{&mcp.TextContent{Text: string(b)}},
		}, nil
	})
}
