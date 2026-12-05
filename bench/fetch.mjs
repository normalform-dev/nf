// Download the benchmark's datasets into bench/data/, load them into their own PostgreSQL databases in the
// compose container, and check every gold query. Usage:
//
//   node bench/fetch.mjs [--only bird|beaver] [--steps download,load,check]
//                        [--bird-dbs california_schools,formula_1,...] [--beaver-max-mb 5]
//
// A full load needs about 5 GB free in the container. On a smaller disk, --bird-dbs loads only some of
// BIRD's eleven databases, and --beaver-max-mb copies the rows of only the dw tables below that size (the
// others are created empty). The check marks the questions those leave without their data as unusable.
// With NF_BENCH_PG_URL, everything goes to that server instead, such as the one bench/pg.mjs runs on this
// machine's disk, and the load goes over a pg connection, because the machine may have no psql.
//
// The downloads are untrusted data. Each dataset gets its own directory, nothing in them is executed, and
// the SQL that reaches PostgreSQL is either the pinned pg_dump, after the filter in lib/dump.mjs, or SQL
// this script writes itself from a SQLite file opened read-only. Both load as bench_owner, a role with no privilege
// outside its own databases, into the databases bird and beaver, never into shop.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import copyStreams from "pg-copy-streams";
import { ADMIN_URL, DATABASES, HOST, PORT, READER, URL_SERVER, readerPool, runOne } from "./lib/db.mjs";
import { filterDump, lex, tableOf } from "./lib/dump.mjs";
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
  // Its URL is not pinned to a revision, so each entry's SHA-256 is: the digests of the copies read on
  // 2026-12-05, whose CRC-32 and size matched the archive's central directory.
  zip: "https://bird-bench.oss-cn-beijing.aliyuncs.com/minidev.zip",
  entries: {
    "minidev/MINIDEV_postgresql/BIRD_dev.sql": { file: "BIRD_dev.sql", sha256: "31b1da211849d24a57c9af7636da46a5b82fc8a3ca1542bb3ebd8775e9a31cec" },
    "minidev/MINIDEV/dev_tables.json": { file: "dev_tables.json", sha256: "48aa9febe7282d1690f3ed1f222dc040c182df83812ba4e9bee956084d99c8ff" },
  },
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
  // fetch decodes a gzip or other Content-Encoding, and Content-Length then counts the encoded bytes, so the length is checked only without one.
  const encoded = (res.headers.get("content-encoding") ?? "identity") !== "identity";
  const expected = encoded ? NaN : Number(res.headers.get("content-length") ?? NaN);
  const part = dest + ".part";
  await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
  const got = statSync(part).size;
  if (Number.isFinite(expected) && got !== expected) throw new Error(`${url}: got ${got} bytes of ${expected}`);
  renameSync(part, dest);
  say(`  got ${dest} (${got} bytes)`);
}

/** Throw unless the file's SHA-256 is the one this script pins. The hash is streamed, because the dump is 1 GB. */
async function checkDigest(file, sha256) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== sha256) throw new Error(`${file}: its SHA-256 is not the one fetch.mjs pins, so it is not the file this loader was checked against`);
}

async function fromZip(url, entries, dir) {
  const missing = Object.entries(entries).filter(([, e]) => !existsSync(join(dir, e.file)));
  if (!missing.length) return say(`  have the entries of ${url}`);
  const list = await listZip(url);
  for (const [name, { file, sha256 }] of missing) {
    const entry = list.find((e) => e.name === name);
    if (!entry) throw new Error(`${url}: no entry ${name}`);
    const part = join(dir, file + ".part");
    await extractEntry(url, entry, part);
    if (statSync(part).size !== entry.uncompressed) throw new Error(`${name}: extracted ${statSync(part).size} bytes of ${entry.uncompressed}`);
    await checkDigest(part, sha256);
    renameSync(part, join(dir, file));
    say(`  got ${join(dir, file)} from the archive (${entry.uncompressed} bytes)`);
  }
}

/** The path of a file from the BIRD archive, after checking its digest, so that a later step never reads a changed copy. */
async function birdFile(name) {
  const { file, sha256 } = BIRD.entries[name];
  const path = join(BIRD.dir, file);
  await checkDigest(path, sha256);
  return path;
}

async function downloadBird() {
  mkdirSync(BIRD.dir, { recursive: true });
  const q = join(BIRD.dir, BIRD.questions.file);
  await download(BIRD.questions.url, q);
  await checkDigest(q, BIRD.questions.sha256);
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

/** The free bytes on the disk of the server's data directory, which must be on this machine. */
async function serverFree() {
  const dir = await admin("postgres", async (c) => (await c.query("SELECT current_setting('data_directory') AS d")).rows[0].d);
  try {
    const fs = statfsSync(dir);
    return fs.bavail * fs.bsize;
  } catch (e) {
    throw new Error(`cannot check the free space of the server's data directory ${dir}, which must be on this machine: ${e.message}`);
  }
}

/**
 * Refuse a load that would leave the server's disk with less than --headroom-mb (default 1 GB) free. The disk is shared with
 * every other database on the server, and a full disk stops them all.
 */
async function ensureSpace(sourceBytes) {
  let free;
  if (URL_SERVER) free = await serverFree();
  else {
    const { tool, name } = container();
    const out = execFileSync(tool, ["exec", name, "df", "-B1", "--output=avail", "/var/lib/postgresql/data"], { encoding: "utf8" });
    free = Number(out.trim().split("\n").pop());
  }
  // A table takes about one and a half times its text in the dump, once its indexes are built.
  const headroom = Number(opt["headroom-mb"]) * 1024 ** 2;
  const need = Math.round(sourceBytes * 1.5) + headroom;
  const gb = (b) => (b / 1024 ** 3).toFixed(2) + " GB";
  if (!(free >= need))
    throw new Error(`the server's disk has ${gb(free)} free, and this load needs about ${gb(need)}, ${gb(headroom)} of it headroom. Free space, or load less with --bird-dbs or --beaver-max-mb`);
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
    // bench_owner has no password, so it can sign on only from inside the container, where psql runs, or
    // during a load over a connection, which gives it a password for that load alone.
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

/** The lines of a stream of text chunks, split at \n only. The text must end with a line end. */
async function* splitLines(chunks) {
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
async function runSql(client, source) {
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

/**
 * Load over a connection as bench_owner, for a server named by NF_BENCH_PG_URL. bench_owner has no
 * password at rest, so it gets a random one for the load and loses it again afterwards, whatever happens.
 */
async function loadOverConnection(db, source) {
  const password = randomBytes(24).toString("hex");
  await admin("postgres", (c) => c.query(`ALTER ROLE bench_owner PASSWORD '${password}'`));
  try {
    const c = new pg.Client({ host: HOST, port: PORT, database: db, user: "bench_owner", password, application_name: "nf-bench-load" });
    await c.connect();
    try {
      await runSql(c, source);
    } finally {
      await c.end().catch(() => {});
    }
  } finally {
    await admin("postgres", (c) => c.query("ALTER ROLE bench_owner PASSWORD NULL"));
  }
}

/** Load a database, and drop it again when the load fails, so that a half-loaded copy holds no disk. */
async function load(db, source) {
  await freshDatabase(db);
  try {
    if (URL_SERVER) {
      await loadOverConnection(db, source);
      await finishDatabase(db);
      return;
    }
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
    // \restrict (psql 17.6 and later) makes psql refuse every meta-command until \unrestrict with this key,
    // which the input cannot know. It backs up the dump filter: a line the filter and psql read differently
    // still cannot run \!. An older psql stops the load at \restrict, as an unknown command.
    const restricted = async function* () {
      yield `\\restrict ${randomBytes(16).toString("hex")}\n`;
      yield* source;
    };
    // When psql fails, its own message is the error, not the broken pipe it leaves behind.
    const [sent, done] = await Promise.allSettled([pipeline(Readable.from(restricted()), child.stdin), exited]);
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
async function birdTables() {
  const tables = JSON.parse(readFileSync(await birdFile("minidev/MINIDEV/dev_tables.json"), "utf8"));
  return Object.fromEntries(tables.map((t) => [t.db_id, t.table_names_original.map((n) => n.toLowerCase())]));
}

async function loadBird() {
  const tables = await birdTables();
  const all = Object.keys(tables);
  const dbs = opt["bird-dbs"] ? opt["bird-dbs"].split(",").map((s) => s.trim()) : all;
  for (const d of dbs) if (!all.includes(d)) throw new Error(`--bird-dbs: ${d} is not a BIRD database. They are: ${all.join(", ")}`);
  const keep = dbs.length === all.length ? undefined : new Set(dbs.flatMap((d) => tables[d]));
  const dump = await birdFile("minidev/MINIDEV_postgresql/BIRD_dev.sql");
  say(`loading BIRD (${dbs.length} of ${all.length} databases) into ${DATABASES.bird}`);
  await ensureSpace(keep ? await dumpBytes(dump, keep) : statSync(dump).size);
  await load(DATABASES.bird, filterDump(linesOf(dump), keep));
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
    await ensureSpace(Object.entries(sizes).reduce((n, [t, b]) => n + (empty.has(t) ? 0 : b), 0));
    await load(DATABASES.beaver, beaverSql(src, empty));
    writeFileSync(join(BEAVER.dir, "loaded.json"), JSON.stringify({ emptyTables: [...empty].sort() }));
  } finally {
    src.close();
  }
}

// ---------- check ----------

/** The questions in the form run.mjs reads. */
async function birdQuestions() {
  const tablesOf = await birdTables();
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
  const questions = set === "bird" ? await birdQuestions() : beaverQuestions();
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
