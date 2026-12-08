// The arms of Part 2 (docs/design/harness-eval.md, "The arms"). Every arm is the same coding agent: the Claude Agent
// SDK with Claude Code's tools and system prompt, in a working folder of its own. The arms differ only in how the
// agent reaches the database: the nf command through Bash, or the tools of a PostgreSQL MCP server. This file lays out
// a run's working folder and says which MCP servers, PATH and system-prompt paragraph the arm gets. The nf-skill arm is
// the nf-cli arm with the normalform skill installed in the project's .claude/skills, as a user installs it.
import { chmodSync, copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SERVERS, SYSTEM_PATH, nfYaml } from "./servers.mjs";

export const ARMS = ["nf-cli", "nf-skill", "toolbox", "postgres-mcp"];
export const NF_ARMS = ["nf-cli", "nf-skill"];
export const MCP_ARMS = ["toolbox", "postgres-mcp"];

/** What a database connection looks like to an arm: { name, host, port, database, user, password, writer? }. */
const conn = (d) => ({ host: d.host, port: d.port, database: d.database, user: d.user, password: d.password });

const named = (dbs) => dbs.map((d) => `\`${d.name}\``).join(" and ");

/**
 * Lay out one run's working folder and say how to start the agent for the arm. dbs lists the task's databases, each
 * reached through the run's witness; nf is the installed nf ({ node, cli, spec, skill }). Returns { mcpServers, path,
 * system, skill, expect }, where skill says whether the run loads the project's skills, and expect lists the MCP servers
 * and the client application names the run may use.
 */
export function layout(arm, { project, dbs, nf }) {
  const one = dbs.length === 1;
  if (NF_ARMS.includes(arm)) {
    const bin = join(project, ".bin");
    mkdirSync(bin, { recursive: true });
    const f = join(bin, "nf");
    writeFileSync(f, `#!/bin/sh\nexec "${nf.node}" "${nf.cli}" "$@"\n`);
    chmodSync(f, 0o755);
    writeFileSync(join(project, "nf.yaml"), nfYaml(Object.fromEntries(dbs.map((d) => [d.name, { ...conn(d), ...(d.writer ? { writer: d.writer } : {}) }]))));
    copyFileSync(nf.spec, join(project, "script.d.ts"));
    // The skill comes from the same packed nf as the command, so that both are this commit's.
    const skill = arm === "nf-skill";
    if (skill) cpSync(nf.skill, join(project, ".claude", "skills", "normalform"), { recursive: true });
    return {
      mcpServers: {},
      skill,
      path: `${bin}:${SYSTEM_PATH}`,
      system: `You query the ${one ? "database" : "databases"} ${named(dbs)} with the nf command (NormalForm), which is on the PATH. The file nf.yaml in this folder configures its ${one ? "source" : "sources"}. nf --help lists its commands, and script.d.ts in this folder describes what a script can use.`,
      expect: { servers: [], applications: ["normalform"] },
    };
  }
  if (MCP_ARMS.includes(arm)) {
    const spec = SERVERS[arm];
    const mcpServers = {};
    for (const d of dbs) {
      const work = join(project, ".servers", d.name);
      mkdirSync(work, { recursive: true });
      const { command, args } = spec.launch(conn(d), work);
      mcpServers[d.name] = { command, args };
    }
    const product = arm === "toolbox" ? "MCP Toolbox for Databases" : "Postgres MCP Pro";
    return {
      mcpServers,
      skill: false,
      path: SYSTEM_PATH,
      system: one
        ? `You query the database \`${dbs[0].name}\` with the tools of its MCP server, \`${dbs[0].name}\` (${product}).`
        : `You query the databases with the tools of their MCP servers (${product}): one server per database, named after it: ${named(dbs)}.`,
      expect: { servers: dbs.map((d) => d.name), applications: null },
    };
  }
  throw new Error(`no arm ${arm}`);
}
