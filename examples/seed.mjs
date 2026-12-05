// Seed the shop: 5 regions, 2,000 customers, 20,000 orders and 60,000 order lines from a
// deterministic generator, the same rows as the Assay prototype. Runs as the admin role.
//   NF_ADMIN_URL  default postgres://postgres:nf-admin-dev@127.0.0.1:54329/$NF_PGDATABASE, where NF_PGDATABASE defaults to shop (the compose container)
import pg from "pg";
import { pathToFileURL } from "node:url";

const url = process.env.NF_ADMIN_URL ?? `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
export const DDL = [
  "CREATE TABLE regions (id INTEGER PRIMARY KEY, name VARCHAR(40) NOT NULL)",
  "CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR(80) NOT NULL, region_id INTEGER NOT NULL REFERENCES regions(id), signup_date DATE NOT NULL)",
  "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), order_date DATE NOT NULL, status VARCHAR(12) NOT NULL)",
  "CREATE TABLE order_lines (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), sku VARCHAR(12) NOT NULL, quantity INTEGER NOT NULL, amount DECIMAL(12,2) NOT NULL)",
];

export function generate() {
  let s = 20261205;
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const day = (base, offset) => new Date(Date.UTC(base, 0, 1 + offset)).toISOString().slice(0, 10);
  const regions = ["North", "South", "East", "West", "Central"].map((name, i) => [i + 1, name]);
  const customers = Array.from({ length: 2000 }, (_, i) => [i + 1, `Customer ${String(i + 1).padStart(4, "0")}`, int(1, 5), day(2022, int(0, 729))]);
  const statuses = ["open", "shipped", "shipped", "shipped", "returned"];
  const orders = Array.from({ length: 20000 }, (_, i) => [i + 1, int(1, 2000), day(2024, int(0, 730)), statuses[int(0, 4)]]);
  const order_lines = Array.from({ length: 60000 }, (_, i) => [i + 1, int(1, 20000), `SKU-${String(int(1, 400)).padStart(4, "0")}`, int(1, 9), (int(100, 49999) / 100).toFixed(2)]);
  return { regions, customers, orders, order_lines };
}

/** Drop and recreate the four tables with the same rows. */
export async function seed(connectionString = url) {
  const c = new pg.Client({ connectionString });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("DROP TABLE IF EXISTS order_lines, orders, customers, regions");
    for (const d of DDL) await c.query(d);
    const data = generate();
    for (const [table, rows] of Object.entries(data)) {
      for (let i = 0; i < rows.length; i += 1000) {
        const chunk = rows.slice(i, i + 1000);
        const width = chunk[0].length;
        const values = chunk.map((_, r) => "(" + Array.from({ length: width }, (_, k) => `$${r * width + k + 1}`).join(", ") + ")").join(", ");
        await c.query(`INSERT INTO ${table} VALUES ${values}`, chunk.flat());
      }
    }
    await c.query("COMMIT");
    await c.query("ANALYZE");
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length]));
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) console.log(JSON.stringify(await seed()));
