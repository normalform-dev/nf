// Runs one statement for nf-connector-sqlite in a child process, so that the connector can kill it at its
// deadline: node:sqlite cannot interrupt a statement. The connector has already checked the statement.
import { DatabaseSync } from "node:sqlite";

process.once("message", (/** @type {any} */ m) => {
  /** @type {unknown} */
  let answer;
  try {
    const db = new DatabaseSync(m.path, { readOnly: true });
    const stmt = db.prepare(m.text);
    stmt.setReadBigInts(true);
    stmt.setReturnArrays(true);
    const rows = [];
    // One row past the limit tells the kit that the result was cut off.
    for (const row of stmt.iterate(...m.params)) if (rows.push(row) > m.maxRows) break;
    answer = { rows };
  } catch (e) {
    const err = /** @type {any} */ (e);
    answer = { error: { message: String(err?.message ?? err), code: err?.code, errcode: err?.errcode } };
  }
  process.send?.(answer, () => process.exit(0));
});
