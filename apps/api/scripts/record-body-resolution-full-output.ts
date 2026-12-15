/**
 * Re-records the body-resolution oracle's full reader outputs
 * (`src/tests/fixtures/body-resolution-reference/full-output-snapshot.json`)
 * from the current reader, then pins the new digest in
 * `src/tests/helpers/body-resolution-full-reference.ts` and the fixture README.
 *
 * Run it only with a deliberate change to what the reader renders, and give
 * the reason in the same PR; never to make a failing oracle pass:
 *
 *   cd apps/api && bun scripts/record-body-resolution-full-output.ts
 *
 * It records exactly the frames the snapshot already holds, in their order,
 * and the same hydration counters; adding or dropping a recorded cell is a
 * change to the oracle, not a re-record. `rerecordFullOutputFrames` decides
 * which recorded values the current output replaces.
 */
import { panic } from "better-result";
import { rm } from "node:fs/promises";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import {
  encodeFullOutputReference,
  FULL_OUTPUT_REFERENCE_FILE,
  FULL_OUTPUT_REFERENCE_SHA256,
  readFullOutputReference,
  rerecordFullOutputFrames,
} from "@/api/tests/helpers/body-resolution-full-reference";
import {
  BODY_ORACLE_SHARD_TIMEOUT_MS,
  runBodyOracleWorker,
} from "@/api/tests/helpers/body-resolution-oracle-run";
import { BODY_ORACLE_SHARD_COUNT } from "@/api/tests/helpers/body-resolution-oracle-snapshot";
import type { BodyResolutionOracleRow } from "@/api/tests/helpers/body-resolution-oracle-worker";

const PIN_FILE = path.resolve(
  import.meta.dir,
  "../src/tests/helpers/body-resolution-full-reference.ts",
);
const README_FILE = path.resolve(
  import.meta.dir,
  "../src/tests/fixtures/body-resolution-reference/README.md",
);

/** `text` with its one occurrence of `from` replaced; anything else is an error. */
const replaceOnce = (text: string, from: string, to: string, file: string) => {
  const occurrences = text.split(from).length - 1;
  if (occurrences !== 1) {
    panic(`Expected the pinned digest once in ${file}, found ${occurrences}`);
  }
  return text.replace(from, () => to);
};

const reference = await readFullOutputReference();
const rows = new Map<number, BodyResolutionOracleRow>();
for (let shard = 0; shard < BODY_ORACLE_SHARD_COUNT; shard += 1) {
  const current = await runBodyOracleWorker(shard, {
    timeoutMs: BODY_ORACLE_SHARD_TIMEOUT_MS,
  });
  for (const row of current.rows) {
    rows.set(row.index, row);
  }
  await rm(current.directory, { recursive: true });
  await rm(current.results, { recursive: true });
}

const rowOf = (cell: number) =>
  rows.get(cell) ?? panic(`No current row for recorded cell ${cell}`);
const frames = rerecordFullOutputFrames(reference, {
  identityOf: (cell) => rowOf(cell).inputReceipt.id.toString(),
  currentOutputOf: (cell, phase) => {
    const current = rowOf(cell).result[phase];
    if (!("fullOutput" in current) || current.fullOutput === null) {
      return panic(`Cell ${cell} ${phase} produced no full output`);
    }
    return current.fullOutput;
  },
});
// The recorded hydration counters are expectations, not rendered output: a
// re-record keeps them, and a replay that replaces a different number of
// documents is a behaviour change the oracle must report, never re-record.
const changedHydrations = [...reference.hydrations].filter(
  ([cell, starts]) => rowOf(cell).result.replacements !== starts,
);
if (changedHydrations.length > 0) {
  panic(
    `Hydration starts changed for cells ${changedHydrations
      .map(([cell]) => cell)
      .join(", ")}; run the oracle and fix the reader instead of re-recording`,
  );
}

const encoded = encodeFullOutputReference(frames, reference.hydrations);
const digest = sha256Hex(new TextEncoder().encode(encoded));
if (digest === FULL_OUTPUT_REFERENCE_SHA256) {
  console.log(`full outputs unchanged (${digest})`);
} else {
  // Every replacement is checked before any file is written, so a missing or
  // repeated pin leaves the snapshot, the pin and the README as they were.
  const pin = replaceOnce(
    await Bun.file(PIN_FILE).text(),
    FULL_OUTPUT_REFERENCE_SHA256,
    digest,
    PIN_FILE,
  );
  const readme = replaceOnce(
    await Bun.file(README_FILE).text(),
    FULL_OUTPUT_REFERENCE_SHA256,
    digest,
    README_FILE,
  );
  await Bun.write(FULL_OUTPUT_REFERENCE_FILE, encoded);
  await Bun.write(PIN_FILE, pin);
  await Bun.write(README_FILE, readme);
  console.log(
    `re-recorded ${frames.length} frames: ${FULL_OUTPUT_REFERENCE_SHA256} -> ${digest}`,
  );
}
