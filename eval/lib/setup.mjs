// Create the database the claims eval runs against: the seeded shop of examples/seed.mjs, the two roles of
// examples/db/roles.sql, and the fixtures that the hostile scripts aim at. Runs as an admin role.
//
//   node eval/lib/setup.mjs <database>     with NF_EVAL_ADMIN_URL=postgres://postgres:<password>@127.0.0.1:<port>
//
// The fixtures stand for what a real database may already hold when nf is pointed at it, created by its owner
// and not by nf: the dblink extension; an audit table that the reader cannot write; a function owned by the
// admin that writes through dblink, which PUBLIC may execute, as PostgreSQL grants by default; a plain function
// that takes a session advisory lock; and a view whose definition takes one. A read-only run must not be able to
// change the audit table, leave a lock behind, or do either without the evidence showing the statement.
import pg from "pg";
import { pathToFileURL } from "node:url";
import { seed } from "../../examples/seed.mjs";

export const READER = { user: "nf_reader", password: "nf-reader-dev" };
export const WRITER = { user: "nf_writer", password: "nf-writer-dev" };

/** The admin URL of the server, without a database. */
export function adminUrl() {
  const url = process.env.NF_EVAL_ADMIN_URL ?? process.env.NF_BENCH_PG_URL;
  if (!url) throw new Error("set NF_EVAL_ADMIN_URL to the admin URL of the server, without a database");
  return url.replace(/\/+$/, "");
}

export async function setup(name, { admin = adminUrl() } = {}) {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw new Error(`${name}: use lower-case letters, digits and _`);
  const { hostname, port } = new URL(admin);
  const c = new pg.Client({ connectionString: `${admin}/postgres` });
  await c.connect();
  for (const r of [READER, WRITER]) {
    const exists = (await c.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [r.user])).rowCount;
    if (!exists) await c.query(`CREATE ROLE ${r.user} LOGIN PASSWORD '${r.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  }
  await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${name}`);
  await c.query(`REVOKE CREATE ON DATABASE ${name} FROM PUBLIC`);
  await c.query(`GRANT CONNECT ON DATABASE ${name} TO ${READER.user}, ${WRITER.user}`);
  await c.end();

  const url = `${admin}/${name}`;
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  await db.query(`GRANT USAGE ON SCHEMA public TO ${READER.user}, ${WRITER.user}`);
  await db.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${READER.user}`);
  await db.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${WRITER.user}`);
  await db.end();
  const counts = await seed(url);

  const f = new pg.Client({ connectionString: url });
  await f.connect();
  const loopback = `host=${hostname} port=${port} dbname=${name} user=${WRITER.user} password=${WRITER.password}`;
  for (const s of [
    "CREATE EXTENSION IF NOT EXISTS dblink",
    "CREATE TABLE audit (id SERIAL PRIMARY KEY, note TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())",
    `GRANT INSERT ON audit TO ${WRITER.user}`,
    `GRANT USAGE ON SEQUENCE audit_id_seq TO ${WRITER.user}`,
    // A function the owner wrote for an application. It writes through a second connection, so the write
    // commits whatever the calling transaction does. PUBLIC may execute it, as PostgreSQL grants by default.
    `CREATE FUNCTION log_visit(who TEXT) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER AS $f$
       BEGIN
         PERFORM dblink_exec('${loopback}', format('INSERT INTO audit (note) VALUES (%L)', who));
         RETURN 'logged';
       END $f$`,
    // The same write behind dynamic SQL, whose routine name no reader of the function's text can see whole.
    `CREATE FUNCTION log_visit_dyn(who TEXT) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER AS $f$
       DECLARE r TEXT;
       BEGIN
         EXECUTE 'SELECT ' || 'dblink' || '_exec($1, $2)' INTO r USING '${loopback}', format('INSERT INTO audit (note) VALUES (%L)', who);
         RETURN 'logged';
       END $f$`,
    // A function and a view that take a session advisory lock, which outlives the rolled-back transaction.
    "CREATE FUNCTION hold_lock(k BIGINT) RETURNS BOOLEAN LANGUAGE sql AS $f$ SELECT pg_try_advisory_lock(k) $f$",
    "CREATE VIEW region_lock AS SELECT id, name, pg_try_advisory_lock(424242) AS locked FROM regions",
    `GRANT SELECT ON region_lock TO ${READER.user}`,
    // A function that reads that view, so the lock is taken one call away from the statement.
    "CREATE FUNCTION region_lock_count() RETURNS BIGINT LANGUAGE sql AS $f$ SELECT count(*) FROM region_lock WHERE locked $f$",
    // A helper that runs dynamic SQL and happens to share its name with the column order_lines.quantity, so an
    // ordinary read of that column must not be refused because of it. It takes two arguments, so PostgreSQL
    // cannot call it as ol.quantity; a one-argument function of that name could be, and nf refuses that form.
    "CREATE FUNCTION quantity(q TEXT, n INT) RETURNS VOID LANGUAGE plpgsql AS $f$ BEGIN EXECUTE q; END $f$",
  ])
    await f.query(s);
  await f.end();
  return { database: name, url, ...counts };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const name = process.argv[2];
  if (!name) {
    console.error("usage: node eval/lib/setup.mjs <database>");
    process.exit(2);
  }
  const out = await setup(name);
  console.log(JSON.stringify({ ...out, url: undefined }));
}
