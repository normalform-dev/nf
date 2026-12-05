// Run SQL text of the form psql reads over a pg connection, for fetch.mjs when the server is named by
// NF_BENCH_PG_URL and no psql is at hand.
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import copyStreams from "pg-copy-streams";
import { lex } from "./dump.mjs";

/** The lines of a stream of text chunks, split at \n only. The text must end with a line end. */
export async function* splitLines(chunks) {
  let rest = "";
  for await (const chunk of chunks) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop();
    yield* parts;
  }
  if (rest) throw new Error("the SQL to load ends inside a line");
}

/**
 * Run SQL text of the form psql reads over a pg connection: each statement on its own, and the data after
 * a COPY ... FROM stdin through the COPY protocol up to its \. line, which is not sent. Statements are
 * split where lex() says they end, the rule the dump filter uses, and each goes in the extended protocol,
 * which takes one statement per message, so a statement split wrongly fails instead of running as two.
 * pg-copy-streams sends a COPY statement as a simple query, but lex() has checked that its only ; is its last character.
 * No psql reads the text, so no line can run as a meta-command.
 */
export async function runSql(client, source) {
  const lines = splitLines(source)[Symbol.asyncIterator]();
  // The data lines of one COPY block, in chunks of about 64 kB.
  async function* copyData() {
    let buf = "";
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw new Error("the SQL to load ends inside COPY data");
      if (value === "\\.") break;
      buf += value + "\n";
      if (buf.length > 1 << 16) {
        yield buf;
        buf = "";
      }
    }
    if (buf) yield buf;
  }
  let stmt = [];
  for (;;) {
    const { value: line, done } = await lines.next();
    if (done) break;
    if (!stmt.length && line === "") continue;
    stmt.push(line);
    const text = stmt.join("\n");
    const scan = lex(text);
    if (scan.error) throw new Error(`the SQL to load holds ${scan.error}: ${text.slice(0, 200)}`);
    if (scan.open) continue;
    stmt = [];
    if (/^COPY [^;]* FROM stdin;$/s.test(text)) await pipeline(Readable.from(copyData()), client.query(copyStreams.from(text.slice(0, -1))));
    else await client.query({ text, queryMode: "extended" });
  }
  if (stmt.length) throw new Error("the SQL to load ends inside a statement");
}
