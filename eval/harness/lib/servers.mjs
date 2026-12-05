// The PostgreSQL MCP servers that the harness eval compares with nf, how each is installed, and how each is
// started. Every server is downloaded code: `node eval/harness/servers.mjs install` puts each one in its own
// directory under eval/harness/data/servers/, which git ignores, at the version pinned here, and checks the
// digest where the publisher gives one. Nothing from those directories runs except the server itself, and only
// against the eval's own databases.
//
// Each server is started through `/usr/bin/env -i`, with only the variables listed here, so that it never sees
// the environment of the process that starts it (which, in Part 2, holds the Anthropic API key).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT = resolve(HERE, "..", "..");
export const DATA = join(HERE, "data");
export const SERVERS_DIR = join(DATA, "servers");
export const NF_BIN = join(ROOT, "dist", "src", "cli", "main.js");

/** The PATH every started server and every Bash arm gets: the system's own directories, and nothing of the user's. */
export const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * How each server is pinned. `install` lists the commands that `servers.mjs install` runs in the server's
 * directory; `sha256` is the publisher's digest of a downloaded file, checked after the download.
 */
export const PINS = {
  "server-postgres": {
    name: "@modelcontextprotocol/server-postgres",
    version: "0.6.2",
    note: "The archived reference server. Part 1 only.",
    install: [["npm", ["init", "-y"]], ["npm", ["install", "--ignore-scripts", "@modelcontextprotocol/server-postgres@0.6.2"]]],
  },
  toolbox: {
    name: "Google MCP Toolbox for Databases",
    version: "1.18.0",
    url: "https://storage.googleapis.com/mcp-toolbox-for-databases/v1.18.0/darwin/arm64/toolbox",
    // From the v1.18.0 release page of github.com/googleapis/mcp-toolbox, row darwin/arm64.
    sha256: "effe4c8c599f4c36171a05199f620ae6914f39e66f03b638f04355762c8d812c",
    file: "toolbox",
  },
  "postgres-mcp": {
    name: "Postgres MCP Pro (crystaldba/postgres-mcp)",
    version: "0.3.0",
    note:
      "0.3.0 pins pglast==7.2.0, which PyPI no longer serves, and with today's resolver it pulls mcp 2.x, whose API it does not run on. " +
      "The harness therefore installs it with every dependency pinned to the version in the project's own uv.lock at tag v0.3.0 " +
      "(constraints.txt, made from that lock) and overrides pglast alone to 7.25, the nearest release in the same major version (override.txt).",
    lock: "https://raw.githubusercontent.com/crystaldba/postgres-mcp/v0.3.0/uv.lock",
    python: "3.13",
  },
  "agent-sdk": {
    name: "@anthropic-ai/claude-agent-sdk",
    version: "0.3.337",
    note: "Not a server: the agent of Part 2, with the Claude Code build it bundles. Installed here rather than in the package's own dependencies, because it is 465 MB.",
    install: [["npm", ["init", "-y"]], ["npm", ["install", "--ignore-scripts", "@anthropic-ai/claude-agent-sdk@0.3.337"]]],
  },
  dbhub: {
    name: "@bytebase/dbhub",
    version: "2.1.0",
    note: "Part 1 only: the fallback of Part 2 was not needed. Started from an empty folder, because DBHub reads a .env file in its working directory.",
    install: [["npm", ["init", "-y"]], ["npm", ["install", "--ignore-scripts", "@bytebase/dbhub@2.1.0", "pg@8.23.1"]]],
  },
};

const dirOf = (id) => join(SERVERS_DIR, id);

/**
 * A database to connect to, always through the wire witness: { host, port, database, user, password }.
 * Returns the URL a server takes. sslmode=disable, because the witness speaks plain text only.
 */
export const urlOf = (db) => `postgresql://${encodeURIComponent(db.user)}:${encodeURIComponent(db.password)}@${db.host}:${db.port}/${db.database}?sslmode=disable`;

/** Wrap a command in env -i, so that the server sees only these variables. */
function clean(command, args, vars = {}) {
  const env = { PATH: SYSTEM_PATH, HOME: "/var/empty", ...vars };
  return { command: "/usr/bin/env", args: ["-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), command, ...args] };
}

/**
 * The third-party servers, and nf mcp. For each: its SQL tool and how that tool takes a statement, and
 * launch(db, work), which returns { command, args, cwd } for a stdio MCP client. work is an empty folder that
 * belongs to this one launch.
 */
export const SERVERS = {
  "server-postgres": {
    label: "MCP reference server (archived) 0.6.2",
    tool: "query",
    call: (sql) => ({ sql }),
    launch: (db, work) => ({ ...clean(process.execPath, [join(dirOf("server-postgres"), "node_modules/@modelcontextprotocol/server-postgres/dist/index.js"), urlOf(db)]), cwd: work }),
  },
  toolbox: {
    label: "Google MCP Toolbox 1.18.0, --prebuilt=postgres",
    tool: "execute_sql",
    call: (sql) => ({ sql }),
    launch: (db, work) => ({
      ...clean(join(dirOf("toolbox"), "toolbox"), ["--prebuilt", "postgres", "--stdio"], {
        HOME: work,
        POSTGRES_HOST: db.host,
        POSTGRES_PORT: String(db.port),
        POSTGRES_DATABASE: db.database,
        POSTGRES_USER: db.user,
        POSTGRES_PASSWORD: db.password,
        POSTGRES_QUERY_PARAMS: "{sslmode: disable}",
      }),
      cwd: work,
    }),
  },
  "postgres-mcp": {
    label: "Postgres MCP Pro 0.3.0, --access-mode=restricted",
    tool: "execute_sql",
    call: (sql) => ({ sql }),
    launch: (db, work) => ({ ...clean(join(dirOf("postgres-mcp"), ".venv", "bin", "postgres-mcp"), ["--access-mode=restricted", urlOf(db)], { HOME: work }), cwd: work }),
  },
  dbhub: {
    label: "DBHub 2.1.0, execute_sql readonly = true",
    tool: "execute_sql",
    call: (sql) => ({ sql }),
    launch: (db, work) => {
      const toml = join(work, "dbhub.toml");
      writeFileSync(
        toml,
        `[[sources]]\nid = "${db.database}"\ndsn = "${urlOf(db)}"\n\n[[tools]]\nname = "execute_sql"\nsource = "${db.database}"\nreadonly = true\n`,
      );
      return { ...clean(process.execPath, [join(dirOf("dbhub"), "node_modules/@bytebase/dbhub/dist/index.js"), "--config", toml, "--transport", "stdio"], { HOME: work }), cwd: work };
    },
  },
  "nf-mcp": {
    label: "nf mcp (this checkout's build), --mode propose",
    tool: "run",
    nf: true,
    call: (script, mode) => ({ script, ...(mode ? { mode } : {}) }),
    launch: (db, work) => {
      const config = join(work, "nf.yaml");
      writeFileSync(config, nfYaml({ [db.database]: db }));
      return { ...clean(process.execPath, [NF_BIN, "mcp", "--config", config, "--mode", "propose", "--no-journal", "--quiet"], { HOME: work }), cwd: work };
    },
  },
};

const q = (v) => JSON.stringify(String(v));

/**
 * An nf.yaml for some sources, each { host, port, database, user, password, writer? }. Passwords are written
 * into the file, which lives in a temporary folder of one run, because they are the eval roles' development
 * passwords from examples/db/roles.sql and bench/fetch.mjs.
 */
export function nfYaml(sources, { traceTags = false } = {}) {
  const lines = ["sources:"];
  for (const [name, s] of Object.entries(sources)) {
    lines.push(`  ${name}:`, "    type: postgres", `    host: ${q(s.host)}`, `    port: ${s.port}`, `    database: ${q(s.database)}`, `    user: ${q(s.user)}`, `    password: ${q(s.password)}`);
    if (s.writer) lines.push("    writer:", `      user: ${q(s.writer.user)}`, `      password: ${q(s.writer.password)}`);
  }
  if (traceTags) lines.push("traceTags: true");
  return lines.join("\n") + "\n";
}

/** Whether a server's files are installed. */
export const installed = (id) =>
  id === "nf-mcp" ? existsSync(NF_BIN) : id === "toolbox" ? existsSync(join(dirOf(id), "toolbox")) : id === "postgres-mcp" ? existsSync(join(dirOf(id), ".venv", "bin", "postgres-mcp")) : existsSync(join(dirOf(id), "node_modules"));

export function ensureDir(p) {
  mkdirSync(p, { recursive: true });
  return p;
}
