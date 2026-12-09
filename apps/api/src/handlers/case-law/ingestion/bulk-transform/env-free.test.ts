import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import * as v from "valibot";

import {
  apiSourceRoot,
  collectApiModuleGraph,
} from "@/api/tests/api-module-graph";

/**
 * The bulk transform runs in a task whose environment is only HOME, NODE_ENV,
 * S3_REGION and TMPDIR: no database, no secrets. Every module below must load
 * and plan there.
 */
const TRANSFORM_DIRECTORY = nodePath.resolve(
  apiSourceRoot,
  "handlers/case-law/ingestion/bulk-transform",
);
const transformModules = (await readdir(TRANSFORM_DIRECTORY))
  .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"))
  .map((entry) => nodePath.resolve(TRANSFORM_DIRECTORY, entry))
  .toSorted();

/** The environments that validate server settings the moment they evaluate. */
const SERVER_ENVIRONMENTS = ["env-base.ts", "env.ts"].map((module) =>
  nodePath.resolve(apiSourceRoot, module),
);

test("the transform's modules are found", () => {
  expect(transformModules.length).toBeGreaterThanOrEqual(4);
});

test.each(transformModules.map((module) => nodePath.basename(module)))(
  "%s reaches no server environment",
  async (entry) => {
    const graph = await collectApiModuleGraph(
      nodePath.resolve(TRANSFORM_DIRECTORY, entry),
    );
    expect(SERVER_ENVIRONMENTS.filter((module) => graph.has(module))).toEqual(
      [],
    );
  },
);

/**
 * What the child runs: every transform module loaded, one recorded cluster
 * planned, and its shard written and read back. Lazy settings reads happen
 * here too, which a static graph cannot see.
 */
const CHILD = `
const modules = ${JSON.stringify(transformModules)};
for (const module of modules) await import(module);
const { recordedClusters } = await import("@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records");
const { planCourtListenerBulkDecision } = await import("@/api/handlers/case-law/ingestion/bulk-transform/courtlistener");
const { openBulkShard } = await import("@/api/handlers/case-law/ingestion/bulk-transform/shard-writer");
const { readBulkShard } = await import("@/api/handlers/case-law/ingestion/bulk-transform/shard-reader");
const { readFile } = await import("node:fs/promises");
const path = await import("node:path");
const shard = openBulkShard({ runId: "env-free", shardId: "env-free-00000", sourceKey: "us-courtlistener", parserVersion: 0, sourceFingerprintVersion: 0, stellaSha: "test", input: { kind: "fixture", name: "recorded-clusters" } });
for (const record of recordedClusters()) {
  await shard.add(await planCourtListenerBulkDecision({ sourceId: "0190c6a4-0000-7000-8000-000000000001", record }));
}
const root = process.env.TMPDIR;
await shard.write(root);
const read = await readBulkShard((name) => readFile(path.join(root, "env-free-00000", name)));
console.log(JSON.stringify({ decisions: read.decisions.length }));
`;

// timeout: a cold child process loads the whole planner graph before it plans.
test("a shard is planned and written with the task's environment alone", async () => {
  const spool = await mkdtemp(nodePath.join(tmpdir(), "bulk-env-free-"));
  try {
    // The task image carries no dotenv file; a checkout's must not leak in.
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "--eval", CHILD],
      {
        cwd: nodePath.resolve(apiSourceRoot, ".."),
        env: {
          HOME: spool,
          NODE_ENV: "production",
          S3_REGION: "eu-central-1",
          TMPDIR: spool,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });
    const { decisions } = v.parse(
      v.strictObject({ decisions: v.number() }),
      JSON.parse(stdout.trim().split("\n").at(-1) ?? ""),
    );
    expect(decisions).toBeGreaterThan(0);
  } finally {
    await rm(spool, { recursive: true, force: true });
  }
}, 120_000);
