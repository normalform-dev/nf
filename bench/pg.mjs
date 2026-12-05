// A PostgreSQL 17 server on this machine's own disk, for a benchmark load that does not fit in the compose
// container. Usage:
//
//   node bench/pg.mjs start [--port 54339]    create the data directory if it is missing, then start the server
//   node bench/pg.mjs stop                    stop the server, keeping its data directory
//   node bench/pg.mjs status                  say whether the server runs
//
// The binaries come from the embedded-postgres package. The data directory is bench/data/pg, which git
// ignores, and the server's log is bench/data/pg.log. The server listens on 127.0.0.1 only, has no Unix
// socket, and asks every role for a password (SCRAM). Its admin role is the superuser postgres, whose
// password the first start makes at random and keeps in bench/data/pg.password, which only this OS user can
// read. A superuser can run shell commands as the OS user who runs the server, so its password must not be
// one that anyone can read in the repository. start prints the line that fetch.mjs and run.mjs need, so
//
//   export "$(node bench/pg.mjs start)"
//
// sets NF_BENCH_PG_URL. pg_ctl starts the server in the background, so it outlives this script; stop it with
// the stop command.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, "data", "pg");
const LOG = join(HERE, "data", "pg.log");
const PASSWORD_FILE = join(HERE, "data", "pg.password");
// The fixed password of a data directory created before bench/pg.mjs made a random one.
const OLD_PASSWORD = "nf-admin-dev";

const { values: opt, positionals } = parseArgs({ options: { port: { type: "string", default: "54339" } }, allowPositionals: true });
const command = positionals[0];
const port = Number(opt.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`--port ${opt.port}: give a port from 1024 to 65535`);

/** A new admin password, in hex so that it needs no escaping in a URL or in SQL. */
const newPassword = () => randomBytes(24).toString("hex");
const savePassword = (p) => writeFileSync(PASSWORD_FILE, p + "\n", { mode: 0o600 });
const readPassword = () => readFileSync(PASSWORD_FILE, "utf8").trim();

/** The path of pg_ctl in the platform package that embedded-postgres installs, such as @embedded-postgres/darwin-arm64. */
async function pgCtl() {
  const name = `@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
  const { pg_ctl } = await import(name);
  return pg_ctl;
}

const running = (ctl) => {
  try {
    execFileSync(ctl, ["status", "-D", DIR], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** The port the running server listens on, from the fourth line of postmaster.pid, whatever --port says now. */
const runningPort = () => Number(readFileSync(join(DIR, "postmaster.pid"), "utf8").split("\n")[3]);

/**
 * Create the data directory: UTF-8, with ICU's en-US collation, which sorts text much as the compose
 * container's glibc en_US.utf8 does. The settings appended to postgresql.conf keep the server on 127.0.0.1
 * and off Unix sockets, whose path would be too long under this checkout on macOS.
 */
async function init() {
  if (existsSync(join(DIR, "PG_VERSION"))) return;
  mkdirSync(dirname(DIR), { recursive: true });
  const password = newPassword();
  const server = new EmbeddedPostgres({
    databaseDir: DIR,
    port,
    user: "postgres",
    password,
    authMethod: "scram-sha-256",
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=en_US.UTF-8", "--locale-provider=icu", "--icu-locale=en-US"],
    onLog: () => {},
    onError: (e) => process.stderr.write(String(e) + "\n"),
  });
  await server.initialise();
  savePassword(password);
  appendFileSync(join(DIR, "postgresql.conf"), `\n# Set by bench/pg.mjs\nlisten_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = ''\n`);
  process.stderr.write(`created ${DIR}\n`);
}

/**
 * Give the admin role a random password when bench/data/pg.password is missing, which is the case for a
 * data directory created while bench/pg.mjs gave every server the same fixed password.
 */
async function rotate(at) {
  if (existsSync(PASSWORD_FILE)) return;
  const password = newPassword();
  const client = new pg.Client({ host: "127.0.0.1", port: at, user: "postgres", password: OLD_PASSWORD, database: "postgres" });
  try {
    await client.connect();
  } catch (e) {
    throw new Error(`${PASSWORD_FILE} is missing and the admin role does not take the old fixed password (${e.message}), so the admin password is unknown`);
  }
  try {
    await client.query(`ALTER ROLE postgres PASSWORD '${password}'`);
  } finally {
    await client.end();
  }
  savePassword(password);
  process.stderr.write(`replaced the fixed admin password with a random one, kept in ${PASSWORD_FILE}\n`);
}

const ctl = await pgCtl();
if (command === "start") {
  await init();
  let at = port;
  if (running(ctl)) {
    at = runningPort();
    process.stderr.write(`the server in ${DIR} already runs on 127.0.0.1:${at}\n`);
  } else {
    execFileSync(ctl, ["start", "-w", "-t", "120", "-D", DIR, "-l", LOG, "-o", `-p ${port}`], { stdio: ["ignore", "ignore", "inherit"] });
    process.stderr.write(`started PostgreSQL on 127.0.0.1:${port}; its log is ${LOG}\n`);
  }
  await rotate(at);
  console.log(`NF_BENCH_PG_URL=postgres://postgres:${readPassword()}@127.0.0.1:${at}`);
} else if (command === "stop") {
  if (running(ctl)) {
    execFileSync(ctl, ["stop", "-w", "-m", "fast", "-D", DIR], { stdio: ["ignore", "ignore", "inherit"] });
    process.stderr.write(`stopped the server; its data stays in ${DIR}\n`);
  } else process.stderr.write("the server does not run\n");
} else if (command === "status") {
  console.log(running(ctl) ? `the server in ${DIR} runs` : "the server does not run");
} else {
  throw new Error("give a command: start, stop or status");
}
