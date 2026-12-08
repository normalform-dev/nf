// Seed the sample shop in the local MySQL container, with the same rows as examples/seed.mjs, and create its two
// accounts: nf_reader, which may only SELECT, and nf_rw, which may also write. It gives the README's command-driver
// example a MySQL to reach. Development only: the passwords are fixed test values, and the container listens on 127.0.0.1.
//   node scripts/mysql-db.mjs [database]     default database: shop
// Start a MySQL container named normalform-mysql first; NF_MYSQL_CONTAINER names another container.
import { spawnSync } from "node:child_process";
import { generate } from "../examples/seed.mjs";

const db = process.argv[2] ?? "shop";
if (!/^\w+$/.test(db)) throw new Error(`${db} is not a plain database name`);
const container = process.env.NF_MYSQL_CONTAINER ?? "normalform-mysql";

const DDL = [
  "CREATE TABLE regions (id INTEGER PRIMARY KEY, name VARCHAR(40) NOT NULL)",
  "CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR(80) NOT NULL, region_id INTEGER NOT NULL, signup_date DATE NOT NULL, FOREIGN KEY (region_id) REFERENCES regions(id))",
  "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, order_date DATE NOT NULL, status VARCHAR(12) NOT NULL, FOREIGN KEY (customer_id) REFERENCES customers(id))",
  "CREATE TABLE order_lines (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, sku VARCHAR(12) NOT NULL, quantity INTEGER NOT NULL, amount DECIMAL(12,2) NOT NULL, FOREIGN KEY (order_id) REFERENCES orders(id))",
];
const literal = (v) =>
  typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`;

const data = generate();
const sql = [
  `DROP DATABASE IF EXISTS ${db}`,
  `CREATE DATABASE ${db}`,
  `USE ${db}`,
  ...DDL,
  ...Object.entries(data).flatMap(([table, rows]) => {
    const out = [];
    for (let i = 0; i < rows.length; i += 1000)
      out.push(
        `INSERT INTO ${table} VALUES ${rows
          .slice(i, i + 1000)
          .map((r) => `(${r.map(literal).join(", ")})`)
          .join(", ")}`,
      );
    return out;
  }),
  `ANALYZE TABLE regions, customers, orders, order_lines`,
  "CREATE USER IF NOT EXISTS 'nf_reader'@'%' IDENTIFIED BY 'nf-reader-dev'",
  "CREATE USER IF NOT EXISTS 'nf_rw'@'%' IDENTIFIED BY 'nf-rw-dev'",
  `GRANT SELECT ON ${db}.* TO 'nf_reader'@'%'`,
  `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP ON ${db}.* TO 'nf_rw'@'%'`,
].join(";\n");

const r = spawnSync(
  "podman",
  ["exec", "-i", container, "mysql", "-uroot", "-pnf-admin-dev", "--silent"],
  {
    input: `${sql};\n`,
    encoding: "utf8",
  },
);
const err = (r.stderr ?? "")
  .split("\n")
  .filter((l) => l && !l.includes("Using a password"))
  .join("\n");
if (r.status !== 0)
  throw new Error(
    `seeding ${db} in ${container} failed: ${err || r.error?.message}`,
  );
console.log(
  JSON.stringify({
    database: db,
    ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])),
  }),
);
