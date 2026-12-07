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
 * change to the oracle, not a re-record. Only `preserve` frames take the
 * current output: a `supplemented` frame is the output before an intended
 * change, which the oracle compares the current output against, so it keeps
 * its recorded value. Within a preserve frame, every field and web view the
 * oracle reads as equal keeps its recorded bytes, so the diff shows only what
 * the oracle compares.
 */
import { panic } from "better-result";
import { rm } from "node:fs/promises";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import {
  encodeFullOutputReference,
  FULL_OUTPUT_REFERENCE_FILE,
  FULL_OUTPUT_REFERENCE_SHA256,
  type FullOutputReferenceFrame,
  readFullOutputReference,
} from "@/api/tests/helpers/body-resolution-full-reference";
import { runBodyOracleWorker } from "@/api/tests/helpers/body-resolution-oracle-run";
import {
  BODY_ORACLE_SHARD_COUNT,
  canonicalOracleJson,
  oracleComparableSurface,
} from "@/api/tests/helpers/body-resolution-oracle-snapshot";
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

const comparable = (value: unknown) =>
  canonicalOracleJson(oracleComparableSurface(value));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `current`, keeping the recorded value of each field and web view that the
 *  oracle reads as equal (it ignores `class` attributes). */
const keepRecordedWhereEqual = (
  recorded: unknown,
  current: unknown,
): unknown => {
  if (comparable(recorded) === comparable(current)) {
    return recorded;
  }
  if (!isRecord(recorded) || !isRecord(current)) {
    return current;
  }
  return Object.fromEntries(
    Object.entries(current).map(([key, item]) => {
      const before = recorded[key];
      if (
        key === "web" &&
        Array.isArray(item) &&
        Array.isArray(before) &&
        item.length === before.length
      ) {
        return [
          key,
          item.map((view: unknown, index) =>
            comparable({ web: [before[index]] }) === comparable({ web: [view] })
              ? before[index]
              : view,
          ),
        ];
      }
      return [key, comparable(before) === comparable(item) ? before : item];
    }),
  );
};

const reference = await readFullOutputReference();
const rows = new Map<number, BodyResolutionOracleRow>();
for (let shard = 0; shard < BODY_ORACLE_SHARD_COUNT; shard += 1) {
  const current = await runBodyOracleWorker(shard);
  for (const row of current.rows) {
    rows.set(row.index, row);
  }
  await rm(current.directory, { recursive: true });
  await rm(current.results, { recursive: true });
}

const rowOf = (cell: number) =>
  rows.get(cell) ?? panic(`No current row for recorded cell ${cell}`);
const frames = reference.entries.map(
  ({ cell, phase, scope }): FullOutputReferenceFrame => {
    const row = rowOf(cell);
    const identity = row.inputReceipt.id.toString();
    const recorded = reference.require(cell, phase, identity).value;
    if (scope === "supplemented") {
      return { cell, phase, scope, identity, value: recorded };
    }
    const current = row.result[phase];
    if (!("fullOutput" in current) || current.fullOutput === null) {
      return panic(`Cell ${cell} ${phase} produced no full output`);
    }
    return {
      cell,
      phase,
      scope,
      identity,
      value: keepRecordedWhereEqual(recorded, current.fullOutput),
    };
  },
);
const hydrations = new Map(
  [...reference.hydrations.keys()].map((cell) => [
    cell,
    rowOf(cell).result.fetchStarts,
  ]),
);

const encoded = encodeFullOutputReference(frames, hydrations);
const digest = sha256Hex(new TextEncoder().encode(encoded));
if (digest === FULL_OUTPUT_REFERENCE_SHA256) {
  console.log(`full outputs unchanged (${digest})`);
} else {
  await Bun.write(FULL_OUTPUT_REFERENCE_FILE, encoded);
  await Bun.write(
    PIN_FILE,
    replaceOnce(
      await Bun.file(PIN_FILE).text(),
      FULL_OUTPUT_REFERENCE_SHA256,
      digest,
      PIN_FILE,
    ),
  );
  await Bun.write(
    README_FILE,
    replaceOnce(
      await Bun.file(README_FILE).text(),
      FULL_OUTPUT_REFERENCE_SHA256,
      digest,
      README_FILE,
    ),
  );
  console.log(
    `re-recorded ${frames.length} frames: ${FULL_OUTPUT_REFERENCE_SHA256} -> ${digest}`,
  );
}
