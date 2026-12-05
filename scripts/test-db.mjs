// Create a seeded copy of the shop database for one worker, so that parallel test runs do not share rows.
//   node scripts/test-db.mjs shop_a     then run the tests with NF_PGDATABASE=shop_a
// It drops and recreates the database, gives the two roles of examples/db/roles.sql the same rights
// they have on shop, and seeds it. Runs as the admin role of the compose container.
import pg from "pg";
import { seed } from "../examples/seed.mjs";

const name = process.argv[2];
if (!name || !/^[a-z][a-z0-9_]{0,40}$/.test(name)) {
  console.error(
    "usage: node scripts/test-db.mjs <name>   (lower-case letters, digits and _)",
  );
  process.exit(2);
}
const base = `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}`;

const admin = new pg.Client({ connectionString: `${base}/postgres` });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${name}`);
await admin.query(`REVOKE CREATE ON DATABASE ${name} FROM PUBLIC`);
await admin.query(`GRANT CONNECT ON DATABASE ${name} TO nf_reader, nf_writer`);
await admin.end();

const db = new pg.Client({ connectionString: `${base}/${name}` });
await db.connect();
await db.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
await db.query("GRANT USAGE ON SCHEMA public TO nf_reader, nf_writer");
await db.query(
  "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO nf_reader",
);
await db.query(
  "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nf_writer",
);
await db.end();

console.log(
  JSON.stringify({ database: name, ...(await seed(`${base}/${name}`)) }),
);
