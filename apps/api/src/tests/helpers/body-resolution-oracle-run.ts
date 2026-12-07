import { panic } from "better-result";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import {
  BODY_ORACLE_SHARD_ENV,
  oracleResultDirectory,
} from "@/api/tests/helpers/body-resolution-oracle-snapshot";
import type { BodyResolutionOracleRow } from "@/api/tests/helpers/body-resolution-oracle-worker";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

export type BodyOracleCoordinate = {
  cell: BodyResolutionOracleRow["coordinates"];
  schemaConstrained: boolean;
  normalizationKey: string;
};

/** The longest one slice's replay may take, in the oracle shard and the
 *  recorder alike. */
export const BODY_ORACLE_SHARD_TIMEOUT_MS = 240_000;

/**
 * Replays one slice of the synthetic matrix in a fresh `bun test` process
 * (fresh database, objects and module caches) and returns its rows. The
 * oracle shards compare these rows; the full-output recorder records them.
 * Callers remove `directory` and `results` when done. With `timeoutMs`, a
 * worker still running then is killed and the run fails.
 */
export const runBodyOracleWorker = async (
  shard: number,
  { timeoutMs }: { timeoutMs?: number } = {},
) => {
  const root = path.resolve(import.meta.dir, "../../../../..");
  const directory = oracleResultDirectory(process.pid);
  await mkdir(directory, { recursive: true });
  const wrapper = path.join(directory, "oracle-worker.test.ts");
  await Bun.write(
    wrapper,
    `import ${JSON.stringify(path.join(root, "apps/api/src/tests/helpers/body-resolution-oracle-worker.ts"))};\n`,
  );
  const api = path.join(root, "apps/api");
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "--tsconfig-override",
      path.join(api, "tsconfig.json"),
      "--preload",
      path.join(api, "src/tests/setup-env.ts"),
      wrapper,
    ],
    {
      cwd: api,
      env: { ...process.env, [BODY_ORACLE_SHARD_ENV]: String(shard) },
      stdout: "pipe",
      stderr: "pipe",
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    },
  );
  const [code, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    panic(
      `Current decision matrix worker failed (${child.signalCode ?? `exit ${code}`}): ${output}\n${errors}`,
    );
  }
  const results = oracleResultDirectory(child.pid);
  const result = asTestRaw<{
    shard: number;
    coordinates: BodyOracleCoordinate[];
    rows: BodyResolutionOracleRow[];
  }>(await Bun.file(path.join(results, "results.json")).json());
  return {
    directory,
    results,
    coordinates: result.coordinates,
    rows: result.rows,
  };
};
