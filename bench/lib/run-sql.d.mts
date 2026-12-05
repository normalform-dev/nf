// Types of run-sql.mjs, for the unit tests.
export declare function splitLines(chunks: Iterable<string> | AsyncIterable<string>): AsyncGenerator<string>;
export declare function runSql(client: { query(q: unknown): unknown }, source: Iterable<string> | AsyncIterable<string>): Promise<void>;
