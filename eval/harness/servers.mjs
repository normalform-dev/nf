// Install the third-party MCP servers that the harness eval compares with nf, each in its own folder under
// eval/harness/data/servers/ (which git ignores), at the versions pinned in lib/servers.mjs.
//
//   node eval/harness/servers.mjs install     download and install every server that is missing
//   node eval/harness/servers.mjs status      say which servers are installed
//
// Everything downloaded is untrusted: npm installs run with --ignore-scripts, the Toolbox binary is checked against
// the SHA-256 on its release page, and Postgres MCP Pro is installed into its own virtual environment with every
// dependency pinned to its own uv.lock at the release tag (see PINS["postgres-mcp"].note).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PINS, SERVERS_DIR, ensureDir, installed } from "./lib/servers.mjs";

const run = (cmd, args, cwd) => {
  const p = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (p.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd}: ${p.stderr.slice(0, 2000)}`);
  return p.stdout;
};

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

async function install(id) {
  const pin = PINS[id];
  const dir = ensureDir(join(SERVERS_DIR, id));
  if (pin.install) for (const [cmd, args] of pin.install) run(cmd, args, dir);
  else if (id === "toolbox") {
    const file = join(dir, pin.file);
    await download(pin.url, file);
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (digest !== pin.sha256) throw new Error(`toolbox: SHA-256 ${digest} is not the release page's ${pin.sha256}`);
    chmodSync(file, 0o755);
  } else if (id === "postgres-mcp") {
    // The project's own lock at the tag, as constraints for every dependency but pglast, which PyPI no longer serves
    // at the locked 7.2 and is overridden to 7.25.
    const lock = join(dir, "uv.lock.v0.3.0");
    await download(pin.lock, lock);
    const pkgs = [...readFileSync(lock, "utf8").matchAll(/\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"\nsource = \{ registry/g)].map((m) => [m[1], m[2]]);
    writeFileSync(join(dir, "constraints.txt"), pkgs.filter(([n]) => n !== "pglast" && n !== "postgres-mcp").map(([n, v]) => `${n}==${v}`).join("\n") + "\n");
    writeFileSync(join(dir, "override.txt"), "pglast==7.25\n");
    run("uv", ["venv", "-q", "--python", pin.python, ".venv"], dir);
    run("uv", ["pip", "install", "-q", "--python", ".venv/bin/python", "--override", "override.txt", "-c", "constraints.txt", `postgres-mcp==${pin.version}`], dir);
  }
}

const cmd = process.argv[2] ?? "status";
for (const id of Object.keys(PINS)) {
  if (cmd === "install" && !installed(id)) {
    console.error(`installing ${PINS[id].name} ${PINS[id].version}`);
    await install(id);
  }
  console.log(`${installed(id) ? "installed" : "missing  "}  ${id.padEnd(16)} ${PINS[id].name} ${PINS[id].version}`);
}
