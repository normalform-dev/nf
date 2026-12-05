// Write the shop's rows into a SQLite file: the same tables and rows as examples/seed.mjs writes into PostgreSQL.
// Run it from the repository, because it reads the generator from examples/seed.mjs:
//   node examples/connectors/sqlite/seed.mjs shop.db
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { DDL, generate } from "../../seed.mjs";

/** Replace the file with a new database holding the four tables. */
export function seedSqlite(file) {
  rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN");
    for (const d of DDL) db.exec(d);
    const data = generate();
    for (const [table, rows] of Object.entries(data)) {
      const insert = db.prepare(`INSERT INTO ${table} VALUES (${rows[0].map(() => "?").join(", ")})`);
      for (const row of rows) insert.run(...row);
    }
    db.exec("COMMIT");
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length]));
  } finally {
    db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node examples/connectors/sqlite/seed.mjs <file.db>");
    process.exit(2);
  }
  console.log(JSON.stringify(seedSqlite(file)));
}
