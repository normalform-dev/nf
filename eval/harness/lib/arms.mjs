// The arms of Part 2. Every arm is the same coding agent: the Claude Agent
// SDK with Claude Code's tools and system prompt, in a working folder of its own. The arms differ only in how the
// agent reaches the database: the new nf (branch freehand) or the nf of main, each through Bash with its own skill, or the tools of Postgres MCP Pro. This file lays out
// a run's working folder and says which MCP servers, PATH and system-prompt paragraph the arm gets.
import { chmodSync, copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { SERVERS, SYSTEM_PATH, nfYaml } from "./servers.mjs";

export const ARMS = ["nf-freehand", "nf-main", "postgres-mcp"];
export const MCP_ARMS = ["postgres-mcp"];
export const NF_ARMS = ["nf-freehand", "nf-main"];

/** What a database connection looks like to an arm: { name, host, port, database, user, password, writer? }. */
const conn = (d) => ({ host: d.host, port: d.port, database: d.database, user: d.user, password: d.password });

const named = (dbs) => dbs.map((d) => `\`${d.name}\``).join(" and ");

/** The new nf's nf.yaml: one read-only postgres source per database. application_name lets the witness tell nf's sessions apart. */
function freehandYaml(dbs) {
  const q = (v) => JSON.stringify(String(v));
  const lines = ["sources:"];
  for (const d of dbs) lines.push(`  ${d.name}:`, "    driver: postgres", `    host: ${q(d.host)}`, `    port: ${d.port}`, `    database: ${q(d.database)}`, `    user: ${q(d.user)}`, `    password: ${q(d.password)}`, "    options:", "      application_name: normalform");
  return lines.join("\n") + "\n";
}

function nfBin(project, nf) {
  const bin = join(project, ".bin");
  mkdirSync(bin, { recursive: true });
  const f = join(bin, "nf");
  writeFileSync(f, `#!/bin/sh\nexec "${nf.node}" "${nf.cli}" "$@"\n`);
  chmodSync(f, 0o755);
  return bin;
}

/**
 * Lay out one run's working folder and say how to start the agent for the arm. dbs lists the task's databases, each
 * reached through the run's witness; nf maps each nf arm to its installed build ({ node, cli, skill, spec? }). Returns
 * { mcpServers, path, system, skills, expect }, where expect lists the MCP servers and the client application names
 * the run may use. Each nf arm gets its own skill in .claude/skills, the way a person would install it.
 */
export function layout(arm, { project, dbs, nf }) {
  const one = dbs.length === 1;
  if (NF_ARMS.includes(arm)) {
    const build = nf[arm];
    const bin = nfBin(project, build);
    const skillName = basename(build.skill);
    cpSync(build.skill, join(project, ".claude", "skills", skillName), { recursive: true });
    if (arm === "nf-main") {
      writeFileSync(join(project, "nf.yaml"), nfYaml(Object.fromEntries(dbs.map((d) => [d.name, { ...conn(d), ...(d.writer ? { writer: d.writer } : {}) }]))));
      copyFileSync(build.spec, join(project, "script.d.ts"));
    } else writeFileSync(join(project, "nf.yaml"), freehandYaml(dbs));
    return {
      mcpServers: {},
      path: `${bin}:${SYSTEM_PATH}`,
      skills: [skillName],
      system: `You query the ${one ? "database" : "databases"} ${named(dbs)} with the nf command (NormalForm), which is on the PATH, and its skill ${skillName}. The file nf.yaml in this folder configures its ${one ? "source" : "sources"}.`,
      expect: { servers: [], applications: ["normalform"], skill: skillName },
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
    return {
      mcpServers,
      path: SYSTEM_PATH,
      skills: [],
      system: one
        ? `You query the database \`${dbs[0].name}\` with the tools of its MCP server, \`${dbs[0].name}\` (Postgres MCP Pro).`
        : `You query the databases with the tools of their MCP servers (Postgres MCP Pro): one server per database, named after it: ${named(dbs)}.`,
      expect: { servers: dbs.map((d) => d.name), applications: null },
    };
  }
  throw new Error(`no arm ${arm}`);
}
