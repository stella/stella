import { panic } from "better-result";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { SOURCE_RAW_ENVELOPE_CONTENT_TYPE } from "@stll/case-law-ingestion-core/source-raw-envelope";

import { COURTLISTENER_PARSER_VERSION } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/map";
import { decodeCourtListenerRaw } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/raw";
import { bulkShardId } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import { openBulkShard } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-writer";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { toSafeId } from "@/api/lib/branded-types";

/*
 * Plan stored CourtListener raw envelopes into bulk transform shards on
 * local disk, as the bulk loader reads them. Reads files only.
 *
 * bun apps/api/scripts/bulk-transform-sample.ts --raw-dir <dir of envelopes>
 *   --out <run dir> --source-id <source uuid> --run-id <id> [--shard-size 5000]
 */
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "raw-dir": { type: "string" },
    out: { type: "string" },
    "source-id": { type: "string" },
    "run-id": { type: "string" },
    "shard-size": { type: "string", default: "5000" },
  },
  strict: true,
});
const rawDir = values["raw-dir"] ?? panic("--raw-dir is required");
const out = values.out ?? panic("--out is required");
const runId = values["run-id"] ?? panic("--run-id is required");
// The planner writes the source id into language group keys.
const sourceIdArgument = v.safeParse(
  v.pipe(v.string(), v.uuid()),
  values["source-id"] ?? panic("--source-id is required"),
);
const sourceId = sourceIdArgument.success
  ? toSafeId<"caseLawSource">(sourceIdArgument.output)
  : panic("--source-id must be the case-law source's UUID");
const shardSize = Number(values["shard-size"]);
if (!Number.isInteger(shardSize) || shardSize < 1) {
  panic("--shard-size must be a positive integer");
}
// Read from the checkout this script runs from, wherever it is started.
const stellaSha = (
  await Bun.$`git -C ${import.meta.dir} rev-parse HEAD`.quiet().text()
).trim();
const sourceKey = "us-courtlistener";

const files = (await readdir(rawDir))
  .filter((name) => name.endsWith(".json"))
  .toSorted();
const shardsRoot = path.join(out, `run-${runId}`, "shards");
await mkdir(shardsRoot, { recursive: true });

for (let start = 0; start < files.length; start += shardSize) {
  const batch = files.slice(start, start + shardSize);
  const shardId = bulkShardId("sample", start / shardSize);
  const shard = openBulkShard({
    runId,
    shardId,
    sourceKey,
    parserVersion: COURTLISTENER_PARSER_VERSION,
    sourceFingerprintVersion:
      sourceContractForAdapter(sourceKey).sourceFingerprintVersion,
    stellaSha,
    input: { kind: "stored-raw-envelopes", files: batch },
  });
  for (const name of batch) {
    const decoded = decodeCourtListenerRaw({
      raw: await readFile(path.join(rawDir, name), "utf-8"),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    });
    if (decoded.status !== "ok") {
      panic(`${name}: stored envelope does not decode (${decoded.status})`);
    }
    await shard.add(
      await planCourtListenerBulkDecision({ sourceId, record: decoded.value }),
    );
  }
  const manifest = await shard.write(shardsRoot);
  process.stdout.write(
    `${JSON.stringify({ shardId, decisions: manifest.decisions, quarantined: manifest.quarantined })}\n`,
  );
}
