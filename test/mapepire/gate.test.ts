// The phase 2 gate: the revenue script gives the same result on PostgreSQL through the native adapter, on
// PostgreSQL through the mapepire adapter, and on Db2 for i through the mapepire adapter. Every envelope is valid
// against spec/envelope.schema.json, and the evidence of each has the same refs and kinds in the same order.
//
// The sources come from examples/nf.yaml (native) and examples/mapepire/nf.yaml (mapepire), through the same
// loading and connecting as nf run. The PostgreSQL parts need the compose container and the jars from
// scripts/build-mapepire.sh, and are skipped without the jars. The Db2 for i parts run only with NF_IBMI_TESTS=1,
// after examples/mapepire/seed-ibmi.mjs has loaded the shop:
//   NF_IBMI_TESTS=1 node --env-file=.env node_modules/.bin/vitest run test/mapepire/gate.test.ts
// Add NF_IBMI_SPECIAL=1 when the profile holds *ALLOBJ, *SECADM or *SERVICE (see source() below).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { beforeAll, describe, expect, it } from "vitest";
import type { Adapter } from "../../spec/adapter.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { connectSource } from "../../src/cli/connector.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type Envelope, run } from "../../src/runtime/run.js";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
process.env.NF_MAPEPIRE_DIR ??= join(root, ".nf", "mapepire");
const dir = process.env.NF_MAPEPIRE_DIR;
const jars =
  existsSync(join(dir, "mapepire-server.jar")) &&
  existsSync(join(dir, "postgresql.jar"));
const ibmi = process.env.NF_IBMI_TESTS === "1";
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const revenue = readFileSync(
  join(root, "examples", "scripts", "revenue.ts"),
  "utf8",
);
const nativeConfig = loadConfig(join(root, "examples", "nf.yaml"));
const mapepireConfig = loadConfig(
  join(root, "examples", "mapepire", "nf.yaml"),
);

/**
 * Connect a source of a config file as nf run does. The example file does not accept special authorities, but the
 * only IBM i profile the gate has run as holds *ALLOBJ, so NF_IBMI_SPECIAL=1 accepts them on the Db2 for i source,
 * as allowSpecialAuthorities: true would, and the envelope then names them in a warning.
 */
function source(cfg: ReturnType<typeof loadConfig>, name: string) {
  const s = resolveSource(cfg, name);
  const special =
    s.allowSpecialAuthorities === true ||
    (s.engine === "db2i" && process.env.NF_IBMI_SPECIAL === "1");
  return {
    connect: (): Promise<Adapter> => connectSource(s, cfg.path),
    allowWritableReader: s.allowWritableReader === true,
    allowUnsafeIdentity: special,
  };
}

/** Run the revenue script for 2025 on one source, which the script sees under the name shop. */
async function revenueOn(spec: ReturnType<typeof source>): Promise<Envelope> {
  const out = await run({
    script: revenue,
    args: { year: 2025 },
    sources: { shop: spec },
    runsDir: null,
    progress: () => {},
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
  return out.envelope;
}
const shapeOf = (e: Envelope) => e.evidence.map((x) => [x.ref, x.kind]);

describe.skipIf(!jars)(
  "phase 2 gate: the revenue script on three engines",
  () => {
    let native: Envelope;
    beforeAll(async () => {
      await seed(adminUrl);
      native = await revenueOn(source(nativeConfig, "shop"));
    }, 120_000);

    it("gives the oracle's figures on PostgreSQL through the native adapter", () => {
      const r = native.result as {
        byRegion: Record<string, string>;
        byMonth: unknown[];
        top5: unknown[];
      };
      expect(r.byRegion).toEqual({
        Central: "1463915.10",
        East: "1619740.69",
        North: "1300494.52",
        South: "1530335.57",
        West: "1587669.66",
      });
      expect(r.byMonth).toHaveLength(60);
      expect(shapeOf(native)).toEqual([
        ["q1", "sql"],
        ["q2", "sql"],
      ]);
    });

    it("gives the same result, refs and kinds on PostgreSQL through the mapepire adapter", async () => {
      const e = await revenueOn(source(mapepireConfig, "shop_jdbc"));
      expect(e.result).toEqual(native.result);
      expect(shapeOf(e)).toEqual(shapeOf(native));
      expect(e.sources[0]).toMatchObject({
        engine: "postgresql",
        level: 3,
        identity: { user: "nf_reader", can_write: false },
        read_only: ["identity", "transaction"],
      });
      expect(e.sources[0]).not.toHaveProperty("job");
    }, 120_000);

    it.skipIf(!ibmi)(
      "gives the same result, refs and kinds on Db2 for i through the mapepire adapter",
      async () => {
        const e = await revenueOn(source(mapepireConfig, "ibmi"));
        expect(e.result).toEqual(native.result);
        expect(shapeOf(e)).toEqual(shapeOf(native));
        expect(e.sources[0]).toMatchObject({
          engine: "db2i",
          level: 2,
          identity: { can_write: true },
          read_only: ["transaction"],
        });
        expect(e.sources[0]?.job?.split("/")).toHaveLength(3);
        expect(e.warnings.some((w) => w.includes("may write"))).toBe(true);
      },
      180_000,
    );
  },
);

// The conformance kit is built in parallel on the branch phase1/conformance. Until src/conformance is on main these
// cases are skipped. They use the kit's interface: runConformance({ connect, seed?, level?, allowWritableReader? })
// returns a report whose reached is the highest level at which every case passed, and whose cases say why one failed.
const kitPath = join(root, "src", "conformance", "index.ts");
const kit = existsSync(kitPath);
describe.skipIf(!kit || !jars)(
  "phase 2 gate: the conformance kit on both engine profiles (skipped until src/conformance/ from phase1/conformance is on main)",
  () => {
    type Report = {
      declared: number;
      reached: number;
      cases: { id: string; status: string; message?: string }[];
    };
    const conform = async (
      spec: ReturnType<typeof source>,
    ): Promise<Report> => {
      const { runConformance } = (await import(
        pathToFileURL(kitPath).href
      )) as {
        runConformance(o: {
          connect: () => Promise<Adapter>;
          allowWritableReader?: boolean;
          allowUnsafeIdentity?: boolean;
        }): Promise<Report>;
      };
      return runConformance({
        connect: spec.connect,
        allowWritableReader: spec.allowWritableReader,
        allowUnsafeIdentity: spec.allowUnsafeIdentity,
      });
    };
    const failed = (r: Report) =>
      JSON.stringify(r.cases.filter((c) => c.status === "fail"));

    it("passes on PostgreSQL through pgjdbc at the level the postgresql profile states", async () => {
      await seed(adminUrl);
      const report = await conform(source(mapepireConfig, "shop_jdbc"));
      expect(report.declared).toBe(3);
      expect(report.reached, failed(report)).toBe(3);
    }, 900_000);

    it.skipIf(!ibmi)(
      "passes on a real IBM i at the level the db2i card states",
      async () => {
        const report = await conform(source(mapepireConfig, "ibmi"));
        expect(report.declared).toBe(2);
        expect(report.reached, failed(report)).toBe(2);
      },
      900_000,
    );
  },
);
