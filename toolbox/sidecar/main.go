// nf-toolbox-sidecar: an MCP server over standard input and output that serves one MCP Toolbox source to nf.
//
// It reads a Toolbox tools.yaml (the flat format), fills in ${NAME} and ${NAME:default} from its environment as
// Toolbox does, opens the named source with Toolbox's own source package, and offers two kinds of MCP tool: the
// four query tools of nf's protocol (execute, describe, explain, catalog; see spec/toolbox-protocol.md), and the
// Toolbox tools attached to the source, run with Toolbox's own tool code. The initialize result carries the
// source's dialect card, identity and Toolbox's read-only answer in _meta under "nf/source".
//
// Exit codes before the server starts: 2 for a file or source that cannot be used (nf reports BAD_CONFIG), 3 for
// a connection that fails (nf reports a failed sign-on). The reason is the last line on standard error.
package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/goccy/go-yaml"
	"github.com/googleapis/mcp-toolbox/internal/log"
	"github.com/googleapis/mcp-toolbox/internal/sources"
	"github.com/googleapis/mcp-toolbox/internal/sources/mysql"
	"github.com/googleapis/mcp-toolbox/internal/sources/postgres"
	"github.com/googleapis/mcp-toolbox/internal/util"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"go.opentelemetry.io/otel/trace/noop"
)

const version = "0.1.0"

// fail ends the process before the MCP server starts, with the reason on standard error.
func fail(code int, format string, args ...any) {
	fmt.Fprintf(os.Stderr, "nf-toolbox-sidecar: "+format+"\n", args...)
	os.Exit(code)
}

const (
	exitConfig = 2
	exitSignOn = 3
)

func main() {
	file := flag.String("tools-file", "", "the Toolbox tools.yaml")
	name := flag.String("source", "", "the source in it; optional when the file has exactly one source")
	flag.Parse()
	if *file == "" {
		fail(exitConfig, "--tools-file is required")
	}

	raw, err := os.ReadFile(*file)
	if err != nil {
		fail(exitConfig, "%s cannot be read: %v", *file, err)
	}
	text, err := expandEnv(string(raw))
	if err != nil {
		fail(exitConfig, "%s: %v", *file, err)
	}
	docs, err := splitDocs(text)
	if err != nil {
		fail(exitConfig, "%s: %v", *file, err)
	}
	srcDoc, err := pickSource(docs, *name)
	if err != nil {
		fail(exitConfig, "%s: %v", *file, err)
	}
	sourceName := srcDoc["name"].(string)

	logger, err := log.NewStdLogger(os.Stderr, os.Stderr, "WARN")
	if err != nil {
		fail(exitConfig, "logger: %v", err)
	}
	ctx := util.WithLogger(util.WithUserAgent(context.Background(), "nf-"+version), logger)

	typ := srcDoc["type"].(string)
	cfg, err := sources.DecodeConfig(ctx, typ, sourceName, decoderOf(srcDoc))
	if err != nil {
		fail(exitConfig, "source %s: %v", sourceName, err)
	}
	// The driver reads 1 and true as true; Toolbox drops an empty value.
	if ms, ok := cfg.(mysql.Config); ok && !slices.Contains([]string{"", "0", "false", "FALSE", "False"}, ms.QueryParams["multiStatements"]) {
		fail(exitConfig, "source %s: queryParams sets multiStatements, which would let one statement turn its session's read-only setting off: remove it", sourceName)
	}
	src, err := cfg.Initialize(ctx, noop.NewTracerProvider().Tracer("nf-toolbox-sidecar"))
	if err != nil {
		fail(exitSignOn, "source %s: %v", sourceName, err)
	}
	// The engine is chosen by the source's own type, whose package gives the connection handle.
	var e engine
	var closePool func()
	switch s := src.(type) {
	case *postgres.Source:
		closePool = s.PostgresPool().Close
		e, err = openPostgres(ctx, s.PostgresPool())
	case *mysql.Source:
		closePool = func() { _ = s.MySQLPool().Close() }
		e, err = openMySQL(ctx, s.MySQLPool())
	default:
		fail(exitConfig, "source %s: type %s is not served", sourceName, typ)
	}
	if err != nil {
		closePool()
		fail(exitSignOn, "source %s: sign-on failed: %v", sourceName, err)
	}

	attached, warnings, err := loadTools(ctx, docs, sourceName, src)
	if err != nil {
		fail(exitConfig, "%s: %v", *file, err)
	}

	server := mcp.NewServer(&mcp.Implementation{Name: "nf-toolbox-sidecar", Version: version}, nil)
	addQueryTools(server, e)
	for _, t := range attached {
		addAttachedTool(ctx, server, t, src, e)
	}
	meta := map[string]any{
		"card":     e.card(),
		"identity": e.identity(),
		"readOnly": src.IsReadOnly(),
		"source":   sourceName,
		"warnings": warnings,
	}
	server.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			res, err := next(ctx, method, req)
			if r, ok := res.(*mcp.InitializeResult); ok && err == nil {
				if r.Meta == nil {
					r.Meta = mcp.Meta{}
				}
				r.Meta["nf/source"] = meta
			}
			return res, err
		}
	})

	err = server.Run(context.Background(), &mcp.StdioTransport{})
	closePool()
	if err != nil && !errors.Is(err, context.Canceled) && !strings.Contains(err.Error(), "EOF") {
		fmt.Fprintf(os.Stderr, "nf-toolbox-sidecar: %v\n", err)
		os.Exit(1)
	}
}

// envRef is Toolbox's variable syntax: ${NAME} and ${NAME:default}.
var envRef = regexp.MustCompile(`\$\{(\w+)(:([^}]*))?\}`)

// expandEnv fills in variables as Toolbox does: a set but empty value counts as unset, ${NAME} without a value is
// an error, ${NAME:default} falls back to the default, and ${NAME:} gives "".
func expandEnv(text string) (string, error) {
	var missing []string
	out := envRef.ReplaceAllStringFunc(text, func(m string) string {
		p := envRef.FindStringSubmatch(m)
		if v := os.Getenv(p[1]); v != "" {
			return v
		}
		if p[2] != "" {
			return p[3]
		}
		missing = append(missing, p[1])
		return m
	})
	if len(missing) > 0 {
		return "", fmt.Errorf("the environment variable %s is not set", strings.Join(missing, ", "))
	}
	return out, nil
}

// splitDocs reads the flat format's YAML documents.
func splitDocs(text string) ([]map[string]any, error) {
	dec := yaml.NewDecoder(strings.NewReader(text))
	var docs []map[string]any
	for {
		var d map[string]any
		if err := dec.Decode(&d); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}
		if d == nil {
			continue
		}
		if _, ok := d["kind"]; !ok {
			return nil, fmt.Errorf("a document has no kind: the file uses Toolbox's older format, which nf does not read; Toolbox's migrate command converts it")
		}
		docs = append(docs, d)
	}
	return docs, nil
}

// servedTypes are the Toolbox source types the sidecar has an engine for.
var servedTypes = map[string]bool{"postgres": true, "mysql": true}

func pickSource(docs []map[string]any, name string) (map[string]any, error) {
	var found []map[string]any
	for _, d := range docs {
		if d["kind"] != "source" {
			continue
		}
		if name == "" || d["name"] == name {
			found = append(found, d)
		}
	}
	switch {
	case len(found) == 0 && name != "":
		return nil, fmt.Errorf("there is no source named %s", name)
	case len(found) == 0:
		return nil, fmt.Errorf("there is no source")
	case len(found) > 1:
		return nil, fmt.Errorf("there are %d sources: name one with --source", len(found))
	}
	d := found[0]
	if _, ok := d["name"].(string); !ok {
		return nil, fmt.Errorf("a source has no name")
	}
	if !servedTypes[fmt.Sprint(d["type"])] {
		return nil, fmt.Errorf("source %s has type %v: nf reaches only types postgres and mysql through Toolbox so far", d["name"], d["type"])
	}
	return d, nil
}

// decoderOf gives Toolbox's decoders one resource's fields, without kind, which only the file format uses.
// A port written as a number becomes a string, the type Toolbox's source configurations declare.
func decoderOf(doc map[string]any) *yaml.Decoder {
	fields := map[string]any{}
	for k, v := range doc {
		if k == "kind" {
			continue
		}
		fields[k] = v
	}
	if p, ok := fields["port"]; ok {
		fields["port"] = fmt.Sprint(p)
	}
	b, _ := yaml.Marshal(fields)
	return yaml.NewDecoder(bytes.NewReader(b))
}
