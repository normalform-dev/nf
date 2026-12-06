package main

import "context"

// engine is what the four query tools need from a database. Each engine keeps all of its knowledge in its own
// file: postgres.go, mysql.go.
type engine interface {
	// read runs one statement on the read path. maxRows < 0 reads every row. With origins, each column that is a
	// plain reference to a table's column gets that column as its origin, when the engine can tell.
	read(ctx context.Context, sql string, params []any, maxRows int, timeoutMs int, origins bool) (*result, error)
	describe(ctx context.Context, sql string) ([]column, error)
	explain(ctx context.Context, sql string, params []any) (map[string]any, error)
	catalog(ctx context.Context, kind string, schema *string, table string) (any, error)
	// refusal is a statement the engine accepts but cannot return as rows, refused before it is sent; nil if none.
	refusal(sql string) *dbError
	// mapError gives an error of the engine, or of a Toolbox tool on it, the contract's shape.
	mapError(err error) *dbError
	card() map[string]any
	identity() map[string]any
}
