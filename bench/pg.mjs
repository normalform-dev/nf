// A PostgreSQL 17 server on this machine's own disk, for a benchmark load that does not fit in the compose
// container. Usage:
//
//   node bench/pg.mjs start [--port 54339]    create the data directory if it is missing, then start the server
//   node bench/pg.mjs stop                    stop the server, keeping its data directory
//   node bench/pg.mjs status                  say whether the server runs
//
// The binaries come from the embedded-postgres package. The data directory is bench/data/pg, which git
// ignores, and the server's log is bench/data/pg.log. The server listens on 127.0.0.1 only, has no Unix
// socket, and asks every role for a password (SCRAM). Its admin role is postgres with the fixed development
// password below, so fetch.mjs and run.mjs reach it with:
//
//   NF_BENCH_PG_URL=postgres://postgres:nf-admin-dev@127.0.0.1:54339
//
// pg_ctl starts the server in the background, so it outlives this script; stop it with the stop command.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import EmbeddedPostgres from "embedded-postgres";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, "data", "pg");
const LOG = join(HERE, "data", "pg.log");
const PASSWORD = "nf-admin-dev";

const { values: opt, positionals } = parseArgs({ options: { port: { type: "string", default: "54339" } }, allowPositionals: true });
const command = positionals[0];
const port = Number(opt.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`--port ${opt.port}: give a port from 1024 to 65535`);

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

/**
 * Create the data directory: UTF-8, with ICU's en-US collation, which sorts text much as the compose
 * container's glibc en_US.utf8 does. The settings appended to postgresql.conf keep the server on 127.0.0.1
 * and off Unix sockets, whose path would be too long under this checkout on macOS.
 */
async function init() {
  if (existsSync(join(DIR, "PG_VERSION"))) return;
  mkdirSync(dirname(DIR), { recursive: true });
  const pg = new EmbeddedPostgres({
    databaseDir: DIR,
    port,
    user: "postgres",
    password: PASSWORD,
    authMethod: "scram-sha-256",
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=en_US.UTF-8", "--locale-provider=icu", "--icu-locale=en-US"],
    onLog: () => {},
    onError: (e) => process.stderr.write(String(e) + "\n"),
  });
  await pg.initialise();
  appendFileSync(join(DIR, "postgresql.conf"), `\n# Set by bench/pg.mjs\nlisten_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = ''\n`);
  process.stderr.write(`created ${DIR}\n`);
}

const ctl = await pgCtl();
if (command === "start") {
  await init();
  if (running(ctl)) {
    process.stderr.write(`the server in ${DIR} already runs\n`);
  } else {
    execFileSync(ctl, ["start", "-w", "-t", "120", "-D", DIR, "-l", LOG, "-o", `-p ${port}`], { stdio: ["ignore", "ignore", "inherit"] });
    process.stderr.write(`started PostgreSQL on 127.0.0.1:${port}; its log is ${LOG}\n`);
  }
  console.log(`NF_BENCH_PG_URL=postgres://postgres:${PASSWORD}@127.0.0.1:${port}`);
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
