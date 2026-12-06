import { panic } from "better-result";
import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import { compareFullOutputRow } from "@/api/tests/helpers/body-resolution-full-compare";
import { readFullOutputReference } from "@/api/tests/helpers/body-resolution-full-reference";
import {
  bodyResolutionIdentityIssues,
  compareBodyResolutionOracleRow,
  type RecordedBodyOracle,
} from "@/api/tests/helpers/body-resolution-oracle-compare";
import {
  BODY_ORACLE_SHARD_ENV,
  bodyOracleFingerprint,
  canonicalOracleJson,
  normalizedOracleIdentity,
  oracleResultDirectory,
} from "@/api/tests/helpers/body-resolution-oracle-snapshot";
import type { BodyResolutionOracleRow } from "@/api/tests/helpers/body-resolution-oracle-worker";
import { BODY_RESOLUTION_REVIEW_CASES } from "@/api/tests/helpers/body-resolution-review-cases";
import {
  compareBodyResolutionReviewRow,
  readBodyResolutionReviewReference,
} from "@/api/tests/helpers/body-resolution-review-reference";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type OracleCoordinate = {
  cell: BodyResolutionOracleRow["coordinates"];
  schemaConstrained: boolean;
  normalizationKey: string;
};

const compareCell = (
  recorded: RecordedBodyOracle,
  row: BodyResolutionOracleRow,
  index: number,
) => {
  const stateIndex = recorded.cells[index];
  const state =
    stateIndex === undefined ? undefined : recorded.states[stateIndex];
  if (state === undefined) {
    panic(`Missing recorded coordinate: ${row.coordinates.key}`);
  }
  const stored = recorded.snapshots[state.stored];
  const hydrated = recorded.snapshots[state.hydrated];
  const expectedInput = recorded.inputs[index];
  if (stored === undefined || hydrated === undefined) {
    panic("Recorded decision state is incomplete");
  }
  if (expectedInput === undefined) {
    panic("Recorded input fingerprint is absent");
  }
  const expectedId = `00000000-0000-7000-8000-${(1000 + index).toString(16).padStart(12, "0")}`;
  expect(row.inputReceipt.id.toString()).toBe(expectedId);
  expect(row.inputReceipt.sourceDocumentId).toBe(`own-${expectedId}`);
  expect(row.inputReceipt.sourceId.toString()).toBe(
    `00000000-0000-7000-8000-${row.coordinates.deferred ? "000000000001" : "000000000002"}`,
  );
  const normalization: unknown = JSON.parse(row.normalizationKey);
  expect(bodyOracleFingerprint(normalization)).toBe(state.normalization);
  expect(
    bodyOracleFingerprint(
      normalizedOracleIdentity(
        { normalization, receipt: row.inputReceipt },
        expectedId,
      ),
    ),
  ).toBe(expectedInput);
  expect(row.actualCorpusMode).toBe("dual-write");
  return compareBodyResolutionOracleRow(
    { stored, hydrated, hydrationStarts: state.hydrationStarts },
    row,
  );
};

// timeout: one fresh embedded database replays the bounded synthetic matrix and
// named mobile reads through the actual public reader and hydration gate.
export const registerBodyOracleShard = (shard: number) => {
  const runCurrent = async () => {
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
      },
    );
    const [code, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) {
      panic(`Current decision matrix worker failed: ${output}\n${errors}`);
    }
    const results = oracleResultDirectory(child.pid);
    const result = asTestRaw<{
      shard: number;
      coordinates: OracleCoordinate[];
      rows: BodyResolutionOracleRow[];
    }>(await Bun.file(path.join(results, "results.json")).json());
    return {
      directory,
      results,
      coordinates: result.coordinates,
      rows: result.rows,
    };
  };

  const fixtureRoot = path.resolve(
    import.meta.dir,
    "../fixtures/body-resolution-reference",
  );
  const readRecorded = async () => {
    const bytes = await Bun.file(
      path.join(fixtureRoot, "output-snapshot.json"),
    ).bytes();
    const readme = await Bun.file(path.join(fixtureRoot, "README.md")).text();
    const expected = /Snapshot SHA-256: `([a-f0-9]{64})`/u.exec(readme)?.[1];
    if (expected === undefined) {
      panic("Recorded decision snapshot digest is absent");
    }
    expect(sha256Hex(bytes)).toBe(expected);
    return asTestRaw<RecordedBodyOracle>(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
  };
  test(`current stored and hydrated reads preserve recorded visible content: slice ${shard}`, async () => {
    const recorded = await readRecorded();
    expect(recorded.schemaVersion).toBe(1);
    expect(recorded.cells).toHaveLength(294);
    // The original recording is immutable; extensions append states and outputs.
    expect(
      sha256Hex(
        `${canonicalOracleJson({
          schemaVersion: recorded.schemaVersion,
          coordinatesSHA256: recorded.coordinatesSHA256,
          cells: recorded.cells.slice(0, 234),
          inputs: recorded.inputs.slice(0, 234),
          states: recorded.states.slice(0, 124),
          snapshots: recorded.snapshots.slice(0, 19),
        })}\n`,
      ),
    ).toBe("68560cfcec026b0b528d569009ef4e181b7dfe3d65d94d0edfcb02f235404337");
    expect(recorded.states).toHaveLength(184);
    const current = await runCurrent();
    expect(current.coordinates).toHaveLength(
      303 + BODY_RESOLUTION_REVIEW_CASES.length,
    );
    const coordinateCells = current.coordinates.map(({ cell }) => cell);
    expect(sha256Hex(`${canonicalOracleJson(recorded)}\n`)).toBe(
      "40b137734a5b023c44112efa4a18a8af27702f3de2e929b5260c4c0733a200fb",
    );
    expect(bodyOracleFingerprint(coordinateCells.slice(0, 234))).toBe(
      recorded.coordinatesSHA256,
    );
    expect(bodyOracleFingerprint(coordinateCells.slice(234, 294))).toBe(
      recorded.appendedCoordinatesSHA256,
    );
    expect(
      coordinateCells.filter((cell) => cell.family === "identity"),
    ).toHaveLength(60);
    const fullReference = await readFullOutputReference();
    expect(
      fullReference.entries.filter(({ scope }) => scope === "supplemented"),
    ).toHaveLength(21);
    expect(
      fullReference.entries.filter(({ scope }) => scope === "preserve").length,
    ).toBe(63);
    const review = await readBodyResolutionReviewReference();
    expect(review.frames).toHaveLength(
      84 + 2 * BODY_RESOLUTION_REVIEW_CASES.length,
    );
    for (const { cell, phase, scope } of fullReference.entries) {
      expect(review.keyed.get(`${cell}:${phase}`)?.scope).toBe(
        scope === "preserve" ? "mcp-exact" : "mcp-additive",
      );
    }
    for (const [offset, fixture] of BODY_RESOLUTION_REVIEW_CASES.entries()) {
      const cell = 303 + offset;
      expect(coordinateCells.at(cell)?.key).toBe(fixture.key);
      for (const phase of ["stored", "hydrated"] as const) {
        const reviewScope =
          "singleHeadnote" in fixture ? "text-parity" : "preserve";
        const beforeWithdrawal =
          "withdrawal" in fixture &&
          fixture.withdrawal === "during-fetch" &&
          phase === "stored";
        expect(review.keyed.get(`${cell}:${phase}`)?.scope).toBe(
          beforeWithdrawal ? "before-withdrawal" : reviewScope,
        );
      }
    }
    const failures = current.rows.flatMap((row) => {
      const { index } = row;
      const expectedId = `00000000-0000-7000-8000-${(1000 + index).toString(16).padStart(12, "0")}`;
      expect(row.inputReceipt.id.toString()).toBe(expectedId);
      const issues = [
        ...(index < recorded.cells.length
          ? compareCell(recorded, row, index)
          : bodyResolutionIdentityIssues(row)),
        ...compareFullOutputRow(fullReference, row, index),
        ...compareBodyResolutionReviewRow(review, row, index),
      ];
      return issues.length === 0 ? [] : [{ key: row.coordinates.key, issues }];
    });
    await Bun.write(
      path.join(current.directory, "failing-cells.json"),
      JSON.stringify(failures, null, 2),
    );
    expect(failures).toEqual([]);
    const invariantOnly = coordinateCells.slice(
      recorded.cells.length,
      recorded.cells.length + 7,
    );
    expect(invariantOnly).toHaveLength(7);
    expect(invariantOnly.every((cell) => cell.family === "generated")).toBe(
      true,
    );
    const matrix = current.coordinates.filter(
      ({ cell }) => cell.family === "matrix",
    );
    expect(matrix).toHaveLength(216);
    expect(matrix.filter(({ cell }) => !cell.redacted)).toHaveLength(108);
    expect(matrix.filter((row) => row.schemaConstrained)).toHaveLength(96);
    const erased = matrix.filter(({ cell }) => cell.redacted);
    expect(erased).toHaveLength(108);
    expect(new Set(erased.map((row) => row.normalizationKey)).size).toBe(6);
    expect(
      new Set(
        current.coordinates.slice(0, 301).map((row) => row.normalizationKey),
      ).size,
    ).toBe(191);
    await rm(current.directory, { recursive: true });
    await rm(current.results, { recursive: true });
  }, 240_000);
};
