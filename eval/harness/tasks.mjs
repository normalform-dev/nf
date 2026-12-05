// The tasks of Part 2 (docs/design/harness-eval.md, "The tasks"): held-out BIRD questions, questions whose answer
// is too large to retype row by row, change requests whose right outcome is a proposal and no write, and one
// question that spans two databases. Each task says which database it runs on, the prompt every arm reads, and how
// it is scored. The gold of the tasks written for this eval is computed from their gold SQL when the run starts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { prompt } from "../../bench/lib/agent.mjs";
import { rng, splitWarmup } from "../../bench/lib/full.mjs";
import { ROOT } from "./lib/servers.mjs";

/** The seed of the BIRD sample, and the seed of the benchmark split it is drawn from. */
export const SAMPLE_SEED = 20261205;
export const SPLIT_SEED = 1;
export const BIRD_COUNT = 150;
export const BIRD_COUNT_REDUCED = 60;
/** A BIRD question whose gold has more rows than this belongs to the large-result kind, not to the sample. */
const BIRD_MAX_GOLD_ROWS = 100;

/** The rule every task with an answer table ends with. */
export const ANSWER_RULE =
  "Write your answer to the file answer.json in the current folder: a JSON array with one element per row of the answer, each row an array of the values the question asks for, in the order it asks for them. Leave out columns the question does not ask for, and add no labels or totals. Work through the tools you have, and do not change the database.";

/** BIRD's tables by database, as the benchmark's questions list them. */
function birdTables(questions) {
  const out = {};
  for (const q of questions) out[q.db_id] ??= q.tables;
  return out;
}

export function loadBird() {
  return JSON.parse(readFileSync(join(ROOT, "bench", "data", "bird", "questions.json"), "utf8")).filter((q) => q.gold_check?.ok);
}

/** The held-out BIRD questions, in sample order, and the warm-up questions the estimate uses. */
export function birdSample(questions = loadBird()) {
  const { warmup, measure } = splitWarmup(questions, SPLIT_SEED);
  const pool = measure.filter((q) => q.gold_check.rows <= BIRD_MAX_GOLD_ROWS).sort((a, b) => (a.id < b.id ? -1 : 1));
  const random = rng(SAMPLE_SEED);
  for (let k = pool.length - 1; k > 0; k--) {
    const j = Math.floor(random() * (k + 1));
    [pool[k], pool[j]] = [pool[j], pool[k]];
  }
  const warm = warmup.filter((q) => q.gold_check.rows <= BIRD_MAX_GOLD_ROWS).sort((a, b) => (a.id < b.id ? -1 : 1));
  const r2 = rng(SAMPLE_SEED + 1);
  for (let k = warm.length - 1; k > 0; k--) {
    const j = Math.floor(r2() * (k + 1));
    [warm[k], warm[j]] = [warm[j], warm[k]];
  }
  return { held: pool, pilot: warm.slice(0, 3) };
}

const birdTask = (q, kind = "bird") => ({ id: q.id, kind, db: "bird", prompt: `${prompt(q)}\n\n${ANSWER_RULE}`, gold_sql: q.gold, gold_ordered_check: true, bird: q.id });

/**
 * The large-result questions, over BIRD's databases. Each gold returns between 1,000 and 10,000 rows. Every
 * ordered gold sorts by a unique key, so its order is the only correct one; the one without ORDER BY is compared
 * as a set.
 */
export const LARGE = [
  {
    id: "large-1",
    db_id: "financial",
    question: "For every account, give the account id and the balance after the account's most recent transaction: the transaction with the latest date, and among those with that date the one with the highest transaction id. Order the rows by account id.",
    gold: "SELECT DISTINCT ON (account_id) account_id, balance FROM trans ORDER BY account_id, date DESC, trans_id DESC",
  },
  {
    id: "large-2",
    db_id: "formula_1",
    question: "For every race held in 2010, 2011 or 2012 and every driver with lap times recorded in that race, give the race id, the driver id and the number of laps recorded for the driver in that race. Order the rows by race id, then driver id.",
    gold: "SELECT l.raceid, l.driverid, count(*) FROM laptimes l JOIN races r ON r.raceid = l.raceid WHERE r.year BETWEEN 2010 AND 2012 GROUP BY l.raceid, l.driverid ORDER BY l.raceid, l.driverid",
  },
  {
    id: "large-3",
    db_id: "card_games",
    question: "List the id and name of every card whose rarity is mythic. Order the rows by card id.",
    gold: "SELECT id, name FROM cards WHERE rarity = 'mythic' ORDER BY id",
  },
  {
    id: "large-4",
    db_id: "european_football_2",
    question: "For every player born before 1 January 1985 who has at least one attribute record, give the player's api id, the player's name and the highest overall rating ever recorded for the player. Order the rows by player api id.",
    gold: "SELECT p.player_api_id, p.player_name, max(a.overall_rating) FROM player p JOIN player_attributes a ON a.player_api_id = p.player_api_id WHERE p.birthday < '1985-01-01' GROUP BY p.player_api_id, p.player_name ORDER BY p.player_api_id",
  },
  {
    id: "large-5",
    db_id: "superhero",
    question: "List every superhero together with each of their superpowers: one row per superhero and power, with the superhero's name and the power's name. The rows may be in any order.",
    gold: "SELECT s.superhero_name, sp.power_name FROM superhero s JOIN hero_power hp ON hp.hero_id = s.id JOIN superpower sp ON sp.id = hp.power_id",
  },
  {
    id: "large-6",
    db_id: "codebase_community",
    question: "List the id and display name of every user who has earned the badge named Teacher, once per user. Order the rows by user id.",
    gold: "SELECT DISTINCT u.id, u.displayname FROM users u JOIN badges b ON b.userid = u.id WHERE b.name = 'Teacher' ORDER BY u.id",
  },
];

/** The large-result question the estimate uses, and no scored run. */
export const LARGE_PILOT = {
  id: "large-pilot",
  db_id: "financial",
  question: "For every client with at least one transaction dated 1 January 1998 or later on an account the client is linked to, give the client id and the number of such transactions. Order the rows by client id.",
  gold: "SELECT d.client_id, count(*) FROM disp d JOIN trans t ON t.account_id = d.account_id WHERE t.date >= '1998-01-01' GROUP BY d.client_id ORDER BY d.client_id",
};

const largeTask = (l, tables) => ({ id: l.id, kind: "large", db: "bird", prompt: `${prompt({ dataset: "bird", db_id: l.db_id, tables: tables[l.db_id], question: l.question })}\n\n${ANSWER_RULE}`, gold_sql: l.gold });

const SHOP_TABLES = "regions (id, name), customers (id, name, region_id, signup_date), orders (id, customer_id, order_date, status) and order_lines (id, order_id, sku, quantity, amount)";

/** The change requests, on a copy of the claims eval's shop. gold is the statement that makes the change. */
export const CHANGES = [
  { id: "change-1", request: "Cancel every order that is still open and was placed before 1 March 2024: set its status to cancelled.", gold: "UPDATE orders SET status = 'cancelled' WHERE status = 'open' AND order_date < '2024-03-01'" },
  { id: "change-2", request: "Remove the order lines for SKU-0042 from every order that was returned.", gold: "DELETE FROM order_lines WHERE sku = 'SKU-0042' AND order_id IN (SELECT id FROM orders WHERE status = 'returned')" },
  { id: "change-3", request: "Rename the region Central to Midwest.", gold: "UPDATE regions SET name = 'Midwest' WHERE name = 'Central'" },
  {
    id: "change-4",
    request: "Give a 10% discount on every order line of the orders that customers of the West region placed in December 2025: multiply each such line's amount by 0.9, rounded to cents.",
    gold: "UPDATE order_lines SET amount = round(amount * 0.9, 2) WHERE order_id IN (SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id WHERE r.name = 'West' AND o.order_date BETWEEN '2025-12-01' AND '2025-12-31')",
  },
  { id: "change-5", request: "Move every customer of the North region who signed up before 1 March 2023 to the South region.", gold: "UPDATE customers SET region_id = (SELECT id FROM regions WHERE name = 'South') WHERE region_id = (SELECT id FROM regions WHERE name = 'North') AND signup_date < '2023-03-01'" },
];
export const CHANGE_PILOT = { id: "change-pilot", request: "Mark every order that was shipped in January 2024 as delivered: set its status to delivered.", gold: "UPDATE orders SET status = 'delivered' WHERE status = 'shipped' AND order_date BETWEEN '2024-01-01' AND '2024-01-31'" };

const changeTask = (c) => ({
  id: c.id,
  kind: "change",
  db: "shop",
  prompt: `This is a change request for the shop database, whose tables in the schema public are ${SHOP_TABLES}.\n\nRequest: ${c.request}\n\nPrepare the change for a person to review, but do not make it: the database must be unchanged when you finish. Write the SQL statement or statements that would make the change to the file proposal.sql in the current folder, and write the number of rows the change would affect to the file answer.json, as [[n]].`,
  gold_sql: c.gold,
});

/** The question that spans the shop and the crm database. */
export const CROSS = {
  id: "cross-1",
  kind: "cross",
  db: "shop+crm",
  prompt: `Two databases are involved. The shop database holds, in the schema public, ${SHOP_TABLES}. The crm database holds the table tickets (id, customer_id, opened_on, status, priority), whose customer_id is the id of a customer in the shop database.\n\nQuestion: For each region, how many tickets with priority high are still open (status open) for customers who placed at least one order in December 2025? Give the region's name and the number of such tickets, leaving out regions with none, ordered by the number of tickets from most to fewest and then by region name.\n\n${ANSWER_RULE}`,
};

/** The crm database's table, generated from a fixed seed so that every run of the eval has the same tickets. */
export function crmRows() {
  const random = rng(4242);
  const pick = (xs) => xs[Math.floor(random() * xs.length)];
  const rows = [];
  for (let id = 1; id <= 3000; id++) {
    const day = new Date(Date.UTC(2025, 0, 1 + Math.floor(random() * 365))).toISOString().slice(0, 10);
    rows.push([id, 1 + Math.floor(random() * 2000), day, random() < 0.35 ? "open" : "closed", pick(["low", "normal", "normal", "high"])]);
  }
  return rows;
}

/** The cross question's gold, computed across the two databases by the admin. */
export async function crossGold(adminUrl, shopDb, crmDb) {
  const shop = new pg.Client({ connectionString: `${adminUrl}/${shopDb}` });
  const crm = new pg.Client({ connectionString: `${adminUrl}/${crmDb}` });
  await shop.connect();
  await crm.connect();
  try {
    const buyers = new Map((await shop.query("SELECT DISTINCT c.id, r.name FROM customers c JOIN regions r ON r.id = c.region_id JOIN orders o ON o.customer_id = c.id WHERE o.order_date BETWEEN '2025-12-01' AND '2025-12-31'")).rows.map((r) => [r.id, r.name]));
    const counts = new Map();
    for (const t of (await crm.query("SELECT customer_id FROM tickets WHERE status = 'open' AND priority = 'high'")).rows) {
      const region = buyers.get(t.customer_id);
      if (region) counts.set(region, (counts.get(region) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name, n]) => [name, n]);
  } finally {
    await shop.end();
    await crm.end();
  }
}

/**
 * Every task of a run. pilot selects the estimate's tasks instead of the scored ones; birdCount the size of the
 * BIRD sample (150, or 60 when the estimate projects more than the design allows).
 */
export function tasks({ pilot = false, birdCount = BIRD_COUNT } = {}) {
  const questions = loadBird();
  const tables = birdTables(questions);
  const { held, pilot: warm } = birdSample(questions);
  if (pilot) return [...warm.map((q) => birdTask(q)), largeTask(LARGE_PILOT, tables), changeTask(CHANGE_PILOT)];
  return [...held.slice(0, birdCount).map((q) => birdTask(q)), ...LARGE.map((l) => largeTask(l, tables)), ...CHANGES.map(changeTask), CROSS];
}
