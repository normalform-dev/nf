// Download the benchmark's datasets into bench/data/, load them into their own PostgreSQL databases in the
// compose container, and check every gold query. Usage:
//
//   node bench/fetch.mjs [--only bird|beaver] [--steps download,load,check]
//                        [--bird-dbs california_schools,formula_1,...] [--beaver-max-mb 5]
//
// A full load needs about 4 GB free in the container. On a smaller disk, --bird-dbs loads only some of
// BIRD's eleven databases, and --beaver-max-mb copies the rows of only the dw tables below that size (the
// others are created empty). The check marks the questions those leave without their data as unusable.
//
// The downloads are untrusted data. Each dataset gets its own directory, nothing in them is executed, and
// the SQL that reaches PostgreSQL is either a pg_dump that passes the whitelist below or SQL this script
// writes itself from a SQLite file opened read-only. Both load as bench_owner, a role with no privilege
// outside its own databases, into the databases bird and beaver, never into shop.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { ADMIN_URL, DATABASES, READER, readerPool, runOne } from "./lib/db.mjs";
import { extractEntry, listZip } from "./lib/remote-zip.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");

// The sources, pinned to a revision where the host allows it. bench/README.md records them and their licences.
const BIRD = {
  dir: join(DATA, "bird"),
  // The 2026 revision of the Mini-Dev questions (CC BY-SA 4.0), with the digest its manifest gives.
  questions: {
    url: "https://huggingface.co/datasets/birdsql/bird_mini_dev/resolve/5b256b5a9c17478f06ed6912612e9a14d17065c8/data/mini_dev_postgresql.jsonl",
    file: "mini_dev_postgresql.jsonl",
    sha256: "ff8b561724d8e643bc906434e9e612cc43a782a385764f1c288ffe82c73cbc2c",
  },
  // The archive of the original release holds the PostgreSQL dump of the eleven databases and their table lists.
  zip: "https://bird-bench.oss-cn-beijing.aliyuncs.com/minidev.zip",
  entries: { "minidev/MINIDEV_postgresql/BIRD_dev.sql": "BIRD_dev.sql", "minidev/MINIDEV/dev_tables.json": "dev_tables.json" },
};
const BEAVER = {
  dir: join(DATA, "beaver"),
  // The questions and gold SQL of the dw database, from the authors' repository (MIT).
  questions: { url: "https://raw.githubusercontent.com/peterbaile/beaver/bccdeb664d27b89ac296133b46553b8113912454/dev_dw.json", file: "dev_dw.json" },
  // The authors publish the data as a MySQL dump on Google Drive and as a gated Hugging Face set. This SQLite
  // copy of the same dw database is the ungated one that the TARGET benchmark mirrors.
  data: {
    url: "https://huggingface.co/datasets/target-benchmark/beaver-corpus/resolve/8b683135f567ed6bef6a6d74cc90dc8de37fc997/test_database/dw/dw.sqlite",
    file: "dw.sqlite",
  },
};

const { values: opt } = parseArgs({
  options: {
    only: { type: "string" },
    steps: { type: "string", default: "download,load,check" },
    container: { type: "string" },
    "bird-dbs": { type: "string" },
    "beaver-max-mb": { type: "string" },
    "headroom-mb": { type: "string", default: "1024" },
  },
});
const steps = new Set(opt.steps.split(","));
const sets = opt.only ? [opt.only] : ["bird", "beaver"];
for (const s of sets) if (!(s in DATABASES)) throw new Error(`--only ${s}: use bird or beaver`);

const say = (line) => process.stderr.write(line + "\n");

// ---------- download ----------

async function download(url, dest) {
  if (existsSync(dest)) return say(`  have ${dest}`);
  mkdirSync(dirname(dest), { recursive: true });
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  const expected = Number(res.headers.get("content-length") ?? NaN);
  const part = dest + ".part";
  await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
  const got = statSync(part).size;
  if (Number.isFinite(expected) && got !== expected) throw new Error(`${url}: got ${got} bytes of ${expected}`);
  renameSync(part, dest);
  say(`  got ${dest} (${got} bytes)`);
}

async function fromZip(url, entries, dir) {
  const missing = Object.entries(entries).filter(([, f]) => !existsSync(join(dir, f)));
  if (!missing.length) return say(`  have the entries of ${url}`);
  const list = await listZip(url);
  for (const [name, file] of missing) {
    const entry = list.find((e) => e.name === name);
    if (!entry) throw new Error(`${url}: no entry ${name}`);
    const part = join(dir, file + ".part");
    await extractEntry(url, entry, part);
    if (statSync(part).size !== entry.uncompressed) throw new Error(`${name}: extracted ${statSync(part).size} bytes of ${entry.uncompressed}`);
    renameSync(part, join(dir, file));
    say(`  got ${join(dir, file)} from the archive (${entry.uncompressed} bytes)`);
  }
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function downloadBird() {
  mkdirSync(BIRD.dir, { recursive: true });
  const q = join(BIRD.dir, BIRD.questions.file);
  await download(BIRD.questions.url, q);
  if (sha256(q) !== BIRD.questions.sha256) throw new Error(`${q}: its digest is not the one the dataset's manifest gives`);
  await fromZip(BIRD.zip, BIRD.entries, BIRD.dir);
}

async function downloadBeaver() {
  mkdirSync(BEAVER.dir, { recursive: true });
  await download(BEAVER.questions.url, join(BEAVER.dir, BEAVER.questions.file));
  await download(BEAVER.data.url, join(BEAVER.dir, BEAVER.data.file));
}

// ---------- load ----------

/** The compose container: --container, $NF_BENCH_CONTAINER, or the container that publishes port 54329. */
function container() {
  for (const tool of ["podman", "docker"]) {
    try {
      const name = opt.container ?? process.env.NF_BENCH_CONTAINER;
      if (name) {
        execFileSync(tool, ["inspect", name], { stdio: "ignore" });
        return { tool, name };
      }
      const lines = execFileSync(tool, ["ps", "--format", "{{.Names}} {{.Ports}}"], { encoding: "utf8" }).split("\n");
      const hit = lines.find((l) => /:54329->5432/.test(l));
      if (hit) return { tool, name: hit.split(" ")[0] };
    } catch {
      // try the next tool
    }
  }
  throw new Error("no container publishes port 54329: start it with npm run db:up, or pass --container");
}

/**
 * Refuse a load that would leave the container's disk with less than --headroom-mb (default 1 GB) free. The volume is shared with
 * every other database in the container, and a full disk stops them all.
 */
function ensureSpace(sourceBytes) {
  const { tool, name } = container();
  const out = execFileSync(tool, ["exec", name, "df", "-B1", "--output=avail", "/var/lib/postgresql/data"], { encoding: "utf8" });
  const free = Number(out.trim().split("\n").pop());
  // A table takes about one and a half times its text in the dump, once its indexes are built.
  const headroom = Number(opt["headroom-mb"]) * 1024 ** 2;
  const need = Math.round(sourceBytes * 1.5) + headroom;
  const gb = (b) => (b / 1024 ** 3).toFixed(2) + " GB";
  if (!(free >= need))
    throw new Error(`the container has ${gb(free)} free, and this load needs about ${gb(need)}, ${gb(headroom)} of it headroom. Free space, or load less with --bird-dbs or --beaver-max-mb`);
}

async function admin(db, fn) {
  const c = new pg.Client({ connectionString: `${ADMIN_URL}/${db}` });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Create the two roles, if they are missing, and an empty database owned by bench_owner. */
async function freshDatabase(db) {
  await admin("postgres", async (c) => {
    // bench_owner has no password, so it can sign on only from inside the container, where psql runs.
    for (const [role, login] of [["bench_owner", "LOGIN"], [READER.user, `LOGIN PASSWORD '${READER.password.replace(/'/g, "''")}'`]]) {
      const exists = (await c.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount;
      if (!exists) await c.query(`CREATE ROLE ${role} ${login} NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    }
    await c.query(`ALTER ROLE ${READER.user} SET default_transaction_read_only = on`);
    await c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${db} OWNER bench_owner`);
    await c.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await c.query(`GRANT CONNECT ON DATABASE ${db} TO ${READER.user}`);
  });
  await admin(db, (c) => c.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC"));
}

/** Give bench_reader SELECT on every table, and gather the planner's statistics. */
async function finishDatabase(db) {
  await admin(db, async (c) => {
    await c.query(`GRANT USAGE ON SCHEMA public TO ${READER.user}`);
    await c.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${READER.user}`);
    await c.query("ANALYZE");
  });
}

/** Load a database, and drop it again when the load fails, so that a half-loaded copy holds no disk. */
async function load(db, source) {
  await freshDatabase(db);
  try {
    const { tool, name } = container();
    const child = spawn(tool, ["exec", "-i", name, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "bench_owner", "-d", db], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
    const exited = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`psql exited ${code}: ${stderr.trim()}`))));
    });
    // When psql fails, its own message is the error, not the broken pipe it leaves behind.
    const [sent, done] = await Promise.allSettled([pipeline(Readable.from(source), child.stdin), exited]);
    if (done.status === "rejected") throw done.reason;
    if (sent.status === "rejected") throw sent.reason;
    await finishDatabase(db);
  } catch (e) {
    await admin("postgres", (c) => c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)).catch(() => {});
    throw e;
  }
}

/** The lines of a file, split at \n only: readline also splits at U+2028 and U+2029, which COPY data may hold. */
async function* linesOf(file) {
  let rest = "";
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop();
    yield* parts;
  }
  if (rest) yield rest;
}

// The statements a plain pg_dump of tables writes. Anything else stops the load. psql would also run a
// meta-command such as \! (a shell command), so no statement outside the COPY data may hold a backslash.
const ALLOWED = [
  /^SET [a-z_]+ = [^;\\]*;$/,
  /^SELECT pg_catalog\.set_config\('search_path', '', false\);$/,
  /^SELECT pg_catalog\.setval\('public\.[\w"]+', \d+, (true|false)\);$/,
  /^CREATE TABLE public\.[\w"]+ \([^\\]*\);$/s,
  /^CREATE SEQUENCE public\.[\w"]+[^\\;]*;$/s,
  /^CREATE (UNIQUE )?INDEX [\w"]+ ON public\.[\w"]+ USING btree \([^\\;]*\);$/,
  /^ALTER TABLE (ONLY )?public\.[\w"]+ ALTER COLUMN [\w"]+ SET DEFAULT nextval\('public\.[\w"]+'::regclass\);$/,
  /^ALTER TABLE (ONLY )?public\.[\w"]+\s+ADD CONSTRAINT [\w"]+ (PRIMARY KEY|UNIQUE|FOREIGN KEY) \([^\\;]*;$/s,
  /^ALTER SEQUENCE public\.[\w"]+ OWNED BY public\.[\w".]+;$/,
];
const OWNER = /^ALTER (TABLE|SEQUENCE) [\w".]+ OWNER TO [\w"]+;$/;
const COPY = /^COPY public\.[\w"]+ \([^\\;]*\) FROM stdin;$/;

/** The table a dump statement is about, in lower case, or null for one that is about no table. */
function tableOf(text) {
  const m =
    /^ALTER SEQUENCE \S+ OWNED BY public\.("?)(\w+)\1\./.exec(text) ??
    /^CREATE (?:UNIQUE )?INDEX \S+ ON public\.("?)(\w+)\1/.exec(text) ??
    /^(?:CREATE TABLE|ALTER TABLE(?: ONLY)?|COPY) public\.("?)(\w+)\1/.exec(text);
  return m ? m[2].toLowerCase() : null;
}

/**
 * Filter a pg_dump: pass whitelisted statements and COPY data, drop OWNER TO, and refuse everything else.
 * With keep, statements about other tables, and their rows, are left out.
 */
async function* filterDump(file, keep) {
  let inCopy = false;
  let skipping = false;
  let stmt = [];
  let n = 0;
  for await (const line of linesOf(file)) {
    n++;
    if (inCopy) {
      if (!skipping) yield line + "\n";
      if (line === "\\.") inCopy = false;
      continue;
    }
    if (!stmt.length && (line === "" || line.startsWith("--"))) continue;
    stmt.push(line);
    if (!line.endsWith(";")) continue;
    const text = stmt.join("\n");
    stmt = [];
    if (OWNER.test(text)) continue;
    const table = tableOf(text);
    const wanted = !keep || table === null || keep.has(table);
    if (COPY.test(text)) {
      inCopy = true;
      skipping = !wanted;
      if (wanted) yield text + "\n";
      continue;
    }
    if (!ALLOWED.some((re) => re.test(text))) throw new Error(`line ${n}: the dump holds a statement this loader does not allow: ${text.slice(0, 200)}`);
    if (wanted) yield text + "\n";
  }
  if (inCopy || stmt.length) throw new Error("the dump ends inside a statement");
}

/** The bytes of COPY data the filter passes for these tables. */
async function dumpBytes(file, keep) {
  let n = 0;
  let cur = false;
  for await (const line of linesOf(file)) {
    if (cur) {
      if (line === "\\.") cur = false;
      else n += line.length + 1;
    } else if (line.startsWith("COPY ")) cur = keep.has(tableOf(line));
  }
  return n;
}

/** BIRD's table names by database, from the archive's dev_tables.json. */
function birdTables() {
  const tables = JSON.parse(readFileSync(join(BIRD.dir, "dev_tables.json"), "utf8"));
  return Object.fromEntries(tables.map((t) => [t.db_id, t.table_names_original.map((n) => n.toLowerCase())]));
}

async function loadBird() {
  const tables = birdTables();
  const all = Object.keys(tables);
  const dbs = opt["bird-dbs"] ? opt["bird-dbs"].split(",").map((s) => s.trim()) : all;
  for (const d of dbs) if (!all.includes(d)) throw new Error(`--bird-dbs: ${d} is not a BIRD database. They are: ${all.join(", ")}`);
  const keep = dbs.length === all.length ? undefined : new Set(dbs.flatMap((d) => tables[d]));
  const dump = join(BIRD.dir, "BIRD_dev.sql");
  say(`loading BIRD (${dbs.length} of ${all.length} databases) into ${DATABASES.bird}`);
  ensureSpace(keep ? await dumpBytes(dump, keep) : statSync(dump).size);
  await load(DATABASES.bird, filterDump(dump, keep));
  writeFileSync(join(BIRD.dir, "loaded.json"), JSON.stringify({ databases: dbs }));
}

/** COPY text format: backslash, tab, newline and carriage return escaped, NULL as \N. PostgreSQL text holds no NUL. */
function copyValue(v) {
  if (v === null || v === undefined) return "\\N";
  if (v instanceof Uint8Array) return "\\\\x" + Buffer.from(v).toString("hex");
  return String(v).replace(/\0/g, "").replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
}
const quote = (name) => '"' + name.replace(/"/g, '""') + '"';

/**
 * SQL for the BEAVER SQLite file. Names are folded to lower case and quoted, so that the gold SQL, which
 * writes them unquoted in upper case, finds them. A column declared INTEGER or float keeps a numeric type
 * only when every value in it has that type, because SQLite lets any column hold any value.
 */
async function* beaverSql(src, empty) {
  const tables = src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  for (const { name } of tables) {
    const cols = src.prepare(`PRAGMA table_info(${quote(name)})`).all();
    const defs = cols.map((c) => {
      const declared = String(c.type).toLowerCase();
      const allow = declared.includes("int") ? ["integer"] : /float|real|double|numeric|decimal/.test(declared) ? ["integer", "real"] : null;
      let type = "text";
      if (allow) {
        const odd = src.prepare(`SELECT count(*) AS n FROM ${quote(name)} WHERE typeof(${quote(c.name)}) NOT IN (${allow.map((t) => `'${t}'`).join(", ")}, 'null')`).get().n;
        if (odd === 0) type = allow.length === 1 ? "bigint" : "double precision";
      }
      return `${quote(c.name.toLowerCase())} ${type}`;
    });
    const table = `public.${quote(name.toLowerCase())}`;
    yield `CREATE TABLE ${table} (\n  ${defs.join(",\n  ")}\n);\n`;
    if (empty.has(name.toLowerCase())) {
      say(`  ${name.toLowerCase()} (no rows)`);
      continue;
    }
    yield `COPY ${table} (${cols.map((c) => quote(c.name.toLowerCase())).join(", ")}) FROM stdin;\n`;
    const read = src.prepare(`SELECT ${cols.map((c) => quote(c.name)).join(", ")} FROM ${quote(name)}`);
    read.setReadBigInts(true);
    read.setReturnArrays(true);
    let chunk = "";
    for (const row of read.iterate()) {
      chunk += row.map(copyValue).join("\t") + "\n";
      if (chunk.length > 1 << 20) {
        yield chunk;
        chunk = "";
      }
    }
    yield chunk + "\\.\n";
    say(`  ${name.toLowerCase()}`);
  }
}

/** The text bytes of each table of a SQLite file, by lower-case name. */
function sqliteSizes(src) {
  const out = {};
  for (const { name } of src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const cols = src.prepare(`PRAGMA table_info(${quote(name)})`).all().map((c) => `coalesce(length(${quote(c.name)}), 0) + 1`);
    out[name.toLowerCase()] = Number(src.prepare(`SELECT coalesce(sum(${cols.join(" + ")}), 0) AS n FROM ${quote(name)}`).get().n);
  }
  return out;
}

async function loadBeaver() {
  const { DatabaseSync } = await import("node:sqlite");
  const src = new DatabaseSync(join(BEAVER.dir, BEAVER.data.file), { readOnly: true });
  try {
    const sizes = sqliteSizes(src);
    const max = opt["beaver-max-mb"] === undefined ? Infinity : Number(opt["beaver-max-mb"]) * 1e6;
    const empty = new Set(Object.keys(sizes).filter((t) => sizes[t] > max));
    say(`loading BEAVER dw into ${DATABASES.beaver}${empty.size ? `, ${empty.size} of ${Object.keys(sizes).length} tables without their rows` : ""}`);
    ensureSpace(Object.entries(sizes).reduce((n, [t, b]) => n + (empty.has(t) ? 0 : b), 0));
    await load(DATABASES.beaver, beaverSql(src, empty));
    writeFileSync(join(BEAVER.dir, "loaded.json"), JSON.stringify({ emptyTables: [...empty].sort() }));
  } finally {
    src.close();
  }
}

// ---------- check ----------

/** The questions in the form run.mjs reads. */
function birdQuestions() {
  const tablesOf = birdTables();
  const loaded = new Set(JSON.parse(readFileSync(join(BIRD.dir, "loaded.json"), "utf8")).databases);
  return readFileSync(join(BIRD.dir, BIRD.questions.file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .map((q) => ({
      id: `bird-${q.question_id}`,
      dataset: "bird",
      database: DATABASES.bird,
      db_id: q.db_id,
      tables: tablesOf[q.db_id] ?? [],
      question: q.question,
      evidence: q.evidence ?? "",
      gold: q.SQL,
      difficulty: q.difficulty ?? null,
      ...(loaded.has(q.db_id) ? {} : { unloaded: `the database ${q.db_id} was not loaded` }),
    }));
}

function beaverQuestions() {
  const raw = JSON.parse(readFileSync(join(BEAVER.dir, BEAVER.questions.file), "utf8"));
  const empty = new Set(JSON.parse(readFileSync(join(BEAVER.dir, "loaded.json"), "utf8")).emptyTables);
  return raw.map((q, i) => {
    const missing = q.gold_tables.map((t) => t.split("#sep#").pop().toLowerCase()).filter((t) => empty.has(t));
    return {
      id: `beaver-dw-${i}`,
      dataset: "beaver",
      database: DATABASES.beaver,
      db_id: q.db_id,
      tables: null,
      question: q.question,
      evidence: "",
      gold: q.sql,
      difficulty: null,
      ...(missing.length ? { unloaded: `the rows of ${missing.join(", ")} were not loaded` } : {}),
    };
  });
}

/** Run every gold query as bench_reader. A question whose gold fails or returns no rows is not used. */
async function check(set) {
  const questions = set === "bird" ? birdQuestions() : beaverQuestions();
  const pool = readerPool(DATABASES[set], { timeoutMs: 120_000, max: 4 });
  let next = 0;
  const work = async () => {
    while (next < questions.length) {
      const q = questions[next++];
      if (q.unloaded) {
        q.gold_check = { ok: false, error: q.unloaded };
        delete q.unloaded;
        continue;
      }
      const t0 = performance.now();
      try {
        const r = await runOne(pool, q.gold, 100_000);
        const ms = Math.round(performance.now() - t0);
        q.gold_check = r.rows.length ? { ok: true, rows: r.rows.length, ms } : { ok: false, rows: 0, ms, error: "the gold query returns no rows" };
      } catch (e) {
        q.gold_check = { ok: false, error: `${e.code ?? ""} ${e.message}`.trim(), ms: Math.round(performance.now() - t0) };
      }
    }
  };
  try {
    await Promise.all([work(), work(), work(), work()]);
  } finally {
    await pool.end();
  }
  const dir = set === "bird" ? BIRD.dir : BEAVER.dir;
  writeFileSync(join(dir, "questions.json"), JSON.stringify(questions, null, 1));
  const ok = questions.filter((q) => q.gold_check.ok).length;
  say(`${set}: ${ok} of ${questions.length} gold queries ran and returned rows; the questions are in ${join(dir, "questions.json")}`);
  const errors = {};
  for (const q of questions.filter((x) => !x.gold_check.ok)) {
    const key = q.gold_check.error.replace(/\b\d+\b/g, "N").slice(0, 120);
    errors[key] = (errors[key] ?? 0) + 1;
  }
  for (const [k, n] of Object.entries(errors).sort((a, b) => b[1] - a[1]).slice(0, 25)) say(`  ${n} × ${k}`);
  return { set, questions: questions.length, usable: ok };
}

const summary = [];
for (const set of sets) {
  if (steps.has("download")) await (set === "bird" ? downloadBird() : downloadBeaver());
  if (steps.has("load")) await (set === "bird" ? loadBird() : loadBeaver());
  if (steps.has("check")) summary.push(await check(set));
}
if (summary.length) console.log(JSON.stringify(summary));
