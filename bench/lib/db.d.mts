// Types of db.mjs, for the tests.
import type pg from "pg";
export declare function runOne(pool: pg.Pool, text: string, maxRows: number): Promise<{ columns: string[]; rows: unknown[][]; truncated: boolean }>;
