// Types of dump.mjs, for the unit tests.
export declare function lex(text: string): { error: string } | { open: true } | { end: true };
export declare function tableOf(text: string): string | null;
export declare function filterDump(lines: Iterable<string> | AsyncIterable<string>, keep?: Set<string>): AsyncGenerator<string>;
