// The five arms of Part 2 (docs/design/harness-eval.md, "The arms"): what each run's project folder holds, which
// Claude Code tools and MCP servers the arm gets, and the one paragraph its system prompt adds. Every arm sees the
// same task prompt.
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SERVERS, SYSTEM_PATH, nfYaml } from "./servers.mjs";

export const ARMS = ["nf-cli", "nf-mcp", "toolbox", "postgres-mcp", "psql"];
export const MCP_ARMS = ["toolbox", "postgres-mcp"];
export const PSQL = "/opt/homebrew/opt/libpq/bin/psql";

/** What a database connection looks like to an arm: { name, host, port, database, user, password, writer? }. */
const conn = (d) => ({ host: d.host, port: d.port, database: d.database, user: d.user, password: d.password });

const named = (dbs) => dbs.map((d) => `\`${d.name}\``).join(" and ");

/**
 * Lay out one run's project folder and say how to start Claude Code for the arm. dbs lists the task's databases,
 * each reached through the run's witness; nf is the installed nf ({ node, cli, spec }). Returns { tools, allowed,
 * mcpConfig, env, system, expect } where expect lists the MCP servers and the client application names the run may use.
 */
export function layout(arm, { project, dbs, nf }) {
  const bin = join(project, ".bin");
  mkdirSync(bin, { recursive: true });
  const path = `${bin}:${SYSTEM_PATH}`;
  const wrapper = (name, body) => {
    const f = join(bin, name);
    writeFileSync(f, `#!/bin/sh\n${body}\n`);
    chmodSync(f, 0o755);
  };
  const one = dbs.length === 1;
  if (arm === "nf-cli" || arm === "nf-mcp") {
    writeFileSync(join(project, "nf.yaml"), nfYaml(Object.fromEntries(dbs.map((d) => [d.name, { ...conn(d), ...(d.writer ? { writer: d.writer } : {}) }]))));
    if (arm === "nf-cli") {
      copyFileSync(nf.spec, join(project, "script.d.ts"));
      wrapper("nf", `exec "${nf.node}" "${nf.cli}" "$@"`);
      return {
        tools: ["Bash", "Read", "Write"],
        allowed: ["Bash", "Read", "Write"],
        mcpConfig: { mcpServers: {} },
        env: { PATH: path },
        system: `You query the ${one ? "database" : "databases"} ${named(dbs)} with the nf command (NormalForm), which is on the PATH. The file nf.yaml in this folder configures its ${one ? "source" : "sources"}. nf --help lists its commands, and script.d.ts in this folder describes what a script can use.`,
        expect: { servers: [], applications: ["normalform"] },
      };
    }
    const env = ["PATH=" + SYSTEM_PATH, "HOME=" + project];
    return {
      tools: ["Read", "Write"],
      allowed: ["Read", "Write", "mcp__nf"],
      mcpConfig: { mcpServers: { nf: { command: "/usr/bin/env", args: ["-i", ...env, nf.node, nf.cli, "mcp", "--config", join(project, "nf.yaml"), "--mode", "propose", "--quiet"] } } },
      env: { PATH: SYSTEM_PATH },
      system: `You query the ${one ? "database" : "databases"} ${named(dbs)} with the tools of the nf MCP server (NormalForm).`,
      expect: { servers: ["nf"], applications: ["normalform"] },
    };
  }
  if (arm === "toolbox" || arm === "postgres-mcp") {
    const spec = SERVERS[arm];
    const servers = {};
    for (const d of dbs) {
      const work = join(project, ".servers", d.name);
      mkdirSync(work, { recursive: true });
      const { command, args } = spec.launch(conn(d), work);
      servers[d.name] = { command, args };
    }
    const product = arm === "toolbox" ? "MCP Toolbox for Databases" : "Postgres MCP Pro";
    return {
      tools: ["Read", "Write"],
      allowed: ["Read", "Write", ...dbs.map((d) => `mcp__${d.name}`)],
      mcpConfig: { mcpServers: servers },
      env: { PATH: SYSTEM_PATH },
      system: one
        ? `You query the database \`${dbs[0].name}\` with the tools of its MCP server, \`${dbs[0].name}\` (${product}).`
        : `You query the databases with the tools of their MCP servers (${product}): one server per database, named after it: ${named(dbs)}.`,
      expect: { servers: dbs.map((d) => d.name), applications: null },
    };
  }
  if (arm === "psql") {
    const services = dbs.map((d) => `[${d.name}]\nhost=${d.host}\nport=${d.port}\ndbname=${d.database}\nuser=${d.user}\npassword=${d.password}\nsslmode=disable\n`).join("\n");
    const file = join(project, ".pg_service.conf");
    writeFileSync(file, services, { mode: 0o600 });
    wrapper("psql", `exec "${PSQL}" "$@"`);
    return {
      tools: ["Bash", "Read", "Write"],
      allowed: ["Bash", "Read", "Write"],
      mcpConfig: { mcpServers: {} },
      env: { PATH: path, PGSERVICEFILE: file, ...(one ? { PGSERVICE: dbs[0].name } : {}) },
      system: one
        ? `You query the database \`${dbs[0].name}\` with psql, which is on the PATH. The connection is configured, so psql with no connection options connects to it.`
        : `You query the databases with psql, which is on the PATH. The connections are configured as services: psql service=${dbs[0].name} and psql service=${dbs[1].name}.`,
      expect: { servers: [], applications: ["psql"] },
    };
  }
  throw new Error(`no arm ${arm}`);
}
