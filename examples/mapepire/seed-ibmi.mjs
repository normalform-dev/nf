// Load the shop into one library on an IBM i: the same four tables and rows as examples/seed.mjs writes into
// PostgreSQL, so that the revenue script returns the same figures on Db2 for i.
//
//   node --env-file=.env examples/mapepire/seed-ibmi.mjs
//
// It reads DB2i_HOST, DB2i_USER and DB2i_PASS from the environment, and the library from NF_IBMI_LIBRARY
// (default NFSCRATCH). It creates the library with CRTLIB when it does not exist, drops and recreates the four
// tables in it, and inserts the rows. It changes nothing outside that library. It needs the jars that
// scripts/build-mapepire.sh writes, in NF_MAPEPIRE_DIR (default .nf/mapepire in this repository).
//
// The library has no journal, so every statement runs with autocommit on, at commitment control *NONE.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startMapepire } from "../../src/adapters/mapepire/client.ts";
import { DDL, generate } from "../seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
const ROWS_PER_INSERT = 500;

/** Create or refill the library. Returns the row count of each table as Db2 for i counts it. */
export async function seedIbmi({
  host = process.env.DB2i_HOST,
  user = process.env.DB2i_USER,
  password = process.env.DB2i_PASS,
  library = process.env.NF_IBMI_LIBRARY || "NFSCRATCH",
  dir = process.env.NF_MAPEPIRE_DIR || join(root, ".nf", "mapepire"),
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  if (!host || !user || !password) throw new Error("set DB2i_HOST, DB2i_USER and DB2i_PASS");
  // A system name: it is pasted into CL and SQL text, so nothing but a plain name may pass.
  const lib = library.toUpperCase();
  if (!/^[A-Z$#@][A-Z0-9_$#@]{0,9}$/.test(lib)) throw new Error(`NF_IBMI_LIBRARY ${JSON.stringify(library)} is not a library name of at most 10 characters`);

  const c = await startMapepire(
    { jar: join(dir, "mapepire-server.jar"), drivers: [join(dir, "jt400.jar")] },
    { url: `jdbc:as400:${host}`, user, password, application: "nf-seed", props: { naming: "sql", prompt: false, "date format": "iso", "time format": "iso" } },
  );
  try {
    const one = async (sql, params = []) => (await c.query(sql, params, { rows: 10 })).rows;
    const exists = (await one("SELECT COUNT(*) FROM TABLE(QSYS2.OBJECT_STATISTICS('QSYS', '*LIB', ?)) AS o", [lib]))[0]?.[0] > 0;
    if (!exists) {
      log(`creating library ${lib}`);
      try {
        await one(`CALL QSYS2.QCMDEXC('CRTLIB LIB(${lib}) TYPE(*TEST) TEXT(''Normal Form scratch library'')')`);
      } catch (e) {
        throw new Error(`the profile cannot create the library ${lib}: ${e.message}`);
      }
    }

    // Drop in the reverse order of the foreign keys, and only the four tables, only in this library.
    const tables = Object.keys(generate());
    for (const t of [...tables].reverse()) {
      const found = (await one("SELECT COUNT(*) FROM QSYS2.SYSTABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?", [lib, t.toUpperCase()]))[0]?.[0];
      if (found > 0) await one(`DROP TABLE ${lib}.${t}`);
    }
    // The DDL names its tables bare; every name is qualified with the library here, so none can land elsewhere.
    for (const d of DDL) await one(d.replace(/\b(CREATE TABLE|REFERENCES) (\w+)/g, `$1 ${lib}.$2`));

    const data = generate();
    for (const [table, rows] of Object.entries(data)) {
      const width = rows[0].length;
      const insertOf = (n) => `INSERT INTO ${lib}.${table} VALUES ${Array.from({ length: n }, () => `(${Array(width).fill("?").join(", ")})`).join(", ")}`;
      // One prepared statement for the full chunks, run again for each, and one for the remainder.
      const full = Math.floor(rows.length / ROWS_PER_INSERT) * ROWS_PER_INSERT;
      if (full) {
        const p = await c.prepare(insertOf(ROWS_PER_INSERT));
        for (let i = 0; i < full; i += ROWS_PER_INSERT) await c.execute(p.id, rows.slice(i, i + ROWS_PER_INSERT).flat());
        await c.closeQuery(p.id);
      }
      if (full < rows.length) {
        const rest = rows.slice(full);
        await c.query(insertOf(rest.length), rest.flat());
      }
      log(`loaded ${rows.length} rows into ${lib}.${table}`);
    }
    const counts = {};
    for (const t of tables) counts[t] = (await one(`SELECT COUNT(*) FROM ${lib}.${t}`))[0]?.[0];
    return { library: lib, ...counts };
  } finally {
    await c.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) console.log(JSON.stringify(await seedIbmi()));
