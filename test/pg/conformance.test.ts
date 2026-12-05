// The gate of phase 1 for the PostgreSQL adapter: the conformance suite, given only a way to connect to the
// seeded shop, reaches level 3, the level its card states.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection the seed uses
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { runConformance } from "../../src/conformance/index.js";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);

describe("the conformance suite on PostgreSQL", () => {
  it("passes at level 3, the level the card states", async () => {
    const report = await runConformance({
      connect: () => connectPostgres(shop),
      seed: () => seed(adminUrl),
    });
    expect(report.cases.filter((c) => c.status === "fail")).toEqual([]);
    expect(report).toMatchObject({
      engine: "postgresql",
      contract: "1.1",
      declared: 3,
      tested: 3,
      reached: 3,
      ok: true,
    });
    // Every case applies to PostgreSQL: its card lists routines and session statements for the guard.
    expect(report.counts).toEqual({
      pass: report.cases.length,
      fail: 0,
      skipped: 0,
    });
    // PostgreSQL reports where a syntax error is, so the position case checks it rather than passing for want of one.
    expect(
      report.cases.find((c) => c.id === "errors.position")?.message,
    ).toBeUndefined();
  }, 300_000);

  it("stops at level 2 without a writer, and skips the change cases", async () => {
    const report = await runConformance({
      connect: () => connectPostgres({ ...shop, writer: undefined }),
    });
    expect(report).toMatchObject({
      declared: 2,
      tested: 2,
      reached: 2,
      ok: true,
    });
    expect(
      report.cases.filter((c) => c.level === 3).map((c) => c.status),
    ).toEqual(["skipped", "skipped", "skipped", "skipped"]);
  }, 300_000);
});
