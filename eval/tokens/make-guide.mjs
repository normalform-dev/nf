// Write guide-bird.md, the guide that arm G reads in place of the script API, once from the build in dist/. It
// calls the build's guideText() with the input the MCP server's guide tool would build for a server set up as arm C
// runs a script: one PostgreSQL source named bird, signed on as bench_reader, observe mode only, the budget arm C
// lifts, a notes folder and no runs folder, and no named tools or saved scripts. The notes folder is named by the
// relative path "notes", from eval/tokens/data, so that the text holds no path of this machine. guide-bird.json
// beside it records the commit, the Node version and the text's hash.
//
//   npm run build
//   export NF_BENCH_PG_URL=postgres://postgres:<password>@127.0.0.1:<port>
//   node eval/tokens/make-guide.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nfSource } from "../../bench/lib/arms.mjs";
import { GUIDE_FILE } from "./guide-arm.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const DATA = join(HERE, "data");
const DATABASE = "bird";
/** Arm C's budget, NF_BUDGET in bench/lib/arms.mjs, which does not export it. */
const BUDGET = { rows: 1_000_000_000, resultBytes: Number.MAX_SAFE_INTEGER };

if (!process.env.NF_BENCH_PG_URL) throw new Error("set NF_BENCH_PG_URL to your own PostgreSQL server, which holds the bird database");
if (!existsSync(join(DATA, "notes"))) throw new Error(`${join(DATA, "notes")} does not exist: copy bench/data/notes there first`);

const { guideText } = await import(join(ROOT, "dist/src/cli/guide.js"));
const { resolveLimits } = await import(join(ROOT, "dist/src/runtime/meta.js"));
const { connectPostgres } = await import(join(ROOT, "dist/src/adapters/postgres/index.js"));

process.chdir(DATA);
const text = await guideText({
  configPath: "nf.yaml",
  sources: [{ entry: { name: DATABASE, from: "nf.yaml", type: "", engine: null, connect: () => connectPostgres(nfSource(DATABASE)), allowWritableReader: false, allowUnsafeIdentity: false } }],
  modes: ["observe"],
  limits: resolveLimits(BUDGET, undefined),
  notesDir: "notes",
  runsDir: null,
  tools: [],
  scripts: [],
  mcp: true,
});
if (/failed to sign on|\/Users\/|\/home\//.test(text)) throw new Error(`the guide failed to sign on or names a path of this machine:\n${text}`);

writeFileSync(GUIDE_FILE, text);
const sha256 = createHash("sha256").update(text).digest("hex");
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
writeFileSync(join(HERE, "guide-bird.json"), JSON.stringify({ command: "node eval/tokens/make-guide.mjs", commit, node: process.version, bytes: Buffer.byteLength(text), sha256 }, null, 2) + "\n");
console.log(`wrote ${GUIDE_FILE}: ${Buffer.byteLength(text)} bytes, sha256 ${sha256.slice(0, 12)}, from ${commit.slice(0, 7)}`);
