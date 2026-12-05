// Arm G: arm C of bench/ with phase 4b's guide in place of the full script API in its system prompt. Everything
// else is arm C's own: the tools, the catalog content's instructions, the notes folder and the handlers. The guide's
// text is read from guide-bird.md beside this file, which make-guide.mjs writes once from the build, so that every
// question reads the same prefix from the prompt cache.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createArm } from "../../bench/lib/arms.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const API_FILE = join(HERE, "..", "..", "bench", "lib", "script-api-full.d.ts");
export const GUIDE_FILE = join(HERE, "guide-bird.md");

/** The part of arm C's system prompt that the guide replaces: the heading, the fence and the script API itself. */
export const apiBlock = (api) => `These are the globals a script sees (spec/script.d.ts):\n\n\`\`\`ts\n${api}\n\`\`\``;
/** What takes its place. */
export const guideBlock = (guide) => `This is Normal Form's guide, which lists everything a script can use:\n\n${guide.trimEnd()}`;

/** Arm C's system prompt with the guide in place of the script API. Throws unless the API block occurs exactly once. */
export function swapApi(system, api, guide) {
  const block = apiBlock(api);
  const parts = system.split(block);
  if (parts.length !== 2) throw new Error(`arm C's system prompt holds the script API block ${parts.length - 1} times, not once: bench/lib/arms.mjs changed`);
  return parts.join(guideBlock(guide));
}

/** Create arm C, or arm G when name is "G", for one question. opts are createArm's. */
export async function createPairArm(name, opts, { guide = readFileSync(GUIDE_FILE, "utf8"), api = readFileSync(API_FILE, "utf8") } = {}) {
  if (name !== "C" && name !== "G") throw new Error(`no arm ${name}: the arms are C and G`);
  const arm = await createArm("C", opts);
  if (name === "G") arm.system = swapApi(arm.system, api, guide);
  return arm;
}
