import { expect, test } from "bun:test";
import path from "node:path";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import { RAW_HASH_ADAPTER_ROOTS } from "../.oxlint-plugins/raw-hash-from-source-fingerprint-scope";
import {
  fingerprintEvolutionFailures,
  readBaseline,
  scanExternalIdentity,
} from "./source-fingerprint-baseline";

const fingerprint = (
  value: string,
  storedInputIdentity: string,
  version: number,
  parserVersion = 1,
) => ({
  fingerprint: value,
  storedInputIdentity,
  version,
  parserVersion,
});

test("the source fingerprint baseline and evolution guard match the tree", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "scripts/source-fingerprint-baseline.ts",
      "--check",
      "--base",
      treeBaseRevision({ repoRoot: path.resolve(import.meta.dir, "..") }),
    ],
    {
      cwd: path.resolve(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(
    result.exitCode,
    `${result.stdout.toString()}${result.stderr.toString()}`,
  ).toBe(0);
}, 120_000);

const DRIVERS = new Set(["pl-courts::search"]);

test("accepts a fingerprint change over changed stored bytes without a version bump", () => {
  expect(
    fingerprintEvolutionFailures(
      { "cz-ns::decision": fingerprint("new", "new-input", 0) },
      { "cz-ns::decision": fingerprint("old", "old-input", 0) },
      DRIVERS,
    ),
  ).toEqual([]);
});

test("rejects an allowlisted adapter hash change over unchanged stored bytes without a version bump", () => {
  expect(
    fingerprintEvolutionFailures(
      { "pl-courts::search": fingerprint("new", "same-input", 0) },
      { "pl-courts::search": fingerprint("old", "same-input", 0) },
      DRIVERS,
    ),
  ).toEqual([
    "pl-courts::search: fixture fingerprint changed without a version bump",
  ]);
});

test("accepts an allowlisted adapter hash change over unchanged stored bytes with a version bump", () => {
  expect(
    fingerprintEvolutionFailures(
      { "pl-courts::search": fingerprint("new", "same-input", 1) },
      { "pl-courts::search": fingerprint("old", "same-input", 0) },
      DRIVERS,
    ),
  ).toEqual([]);
});

test("accepts a listed driver's hash change over unchanged stored bytes when its parser version advanced", () => {
  expect(
    fingerprintEvolutionFailures(
      { "pl-courts::search": fingerprint("new", "same-input", 0, 40) },
      { "pl-courts::search": fingerprint("old", "same-input", 0, 39) },
      DRIVERS,
    ),
  ).toEqual([]);
});

test("rejects a conforming source's hash change over unchanged stored bytes even when its parser version advanced", () => {
  expect(
    fingerprintEvolutionFailures(
      { "cz-ns::decision": fingerprint("new", "same-input", 0, 40) },
      { "cz-ns::decision": fingerprint("old", "same-input", 0, 39) },
      DRIVERS,
    ),
  ).toEqual([
    "cz-ns::decision: fixture fingerprint changed without a version bump",
  ]);
});

test("a base row from before parser versions were recorded lets only a driver's hash move over the same stored bytes", () => {
  const unrecorded = {
    fingerprint: "old",
    storedInputIdentity: "same-input",
    version: 0,
  };
  expect(
    fingerprintEvolutionFailures(
      {
        "pl-courts::search": fingerprint("new", "same-input", 0, 39),
        "cz-ns::decision": fingerprint("new", "same-input", 0, 40),
      },
      { "pl-courts::search": unrecorded, "cz-ns::decision": unrecorded },
      DRIVERS,
    ),
  ).toEqual([
    "cz-ns::decision: fixture fingerprint changed without a version bump",
  ]);
});

test("a driver whose parser version stayed still needs a version bump", () => {
  expect(
    fingerprintEvolutionFailures(
      { "pl-courts::search": fingerprint("new", "same-input", 0, 39) },
      { "pl-courts::search": fingerprint("old", "same-input", 0, 39) },
      DRIVERS,
    ),
  ).toEqual([
    "pl-courts::search: fixture fingerprint changed without a version bump",
  ]);
});

test("a driver row that records no parser version cannot account for a moved hash", () => {
  expect(
    fingerprintEvolutionFailures(
      {
        "pl-courts::search": {
          fingerprint: "new",
          storedInputIdentity: "same-input",
          version: 0,
        },
      },
      { "pl-courts::search": fingerprint("old", "same-input", 0, 39) },
      DRIVERS,
    ),
  ).toEqual([
    "pl-courts::search: fixture fingerprint changed without a version bump",
  ]);
});

test("the tree's baseline records a parser version on exactly its driver rows", () => {
  const baseline = readBaseline();
  const drivers = new Set(Object.keys(baseline.drivers));
  expect(drivers.size).toBeGreaterThan(0);
  expect(
    Object.entries(baseline.fingerprints)
      .filter(
        ([key, { parserVersion }]) =>
          drivers.has(key) !== (parserVersion !== undefined),
      )
      .map(([key]) => key),
  ).toEqual([]);
});

test("every exempt file lies under a root the rule and its census govern", () => {
  const exempt = Object.keys(readBaseline().files);
  expect(exempt.length).toBeGreaterThan(0);
  expect(
    exempt.filter(
      (file) =>
        !RAW_HASH_ADAPTER_ROOTS.some((root) => file.startsWith(`${root}/`)),
    ),
  ).toEqual([]);
});

test("rejects a fingerprint version decrease", () => {
  expect(
    fingerprintEvolutionFailures(
      { "cz-ns::decision": fingerprint("same", "same-input", 0) },
      { "cz-ns::decision": fingerprint("same", "same-input", 1) },
      DRIVERS,
    ),
  ).toEqual(["cz-ns::decision: fingerprint version decreased"]);
});

test("rejects a parser version decrease", () => {
  expect(
    fingerprintEvolutionFailures(
      { "pl-courts::search": fingerprint("same", "same-input", 0, 38) },
      { "pl-courts::search": fingerprint("same", "same-input", 0, 39) },
      DRIVERS,
    ),
  ).toEqual(["pl-courts::search: parser version decreased"]);
});

test("writer keys preserve method ownership and omit accessor and constructor names", () => {
  const file = "apps/api/src/example.ts";
  const source = `
    const writer = { save() { return { externalSource: "x", externalId: id }; } };
    class Writer {
      save() { return { externalSource: "x", externalId: id }; }
      get value() { return { externalSource: "x", externalId: id }; }
      constructor() { const row = { externalSource: "x", externalId: id }; }
    }
  `;
  expect(
    scanExternalIdentity([{ path: file, source }]).map(({ key }) => key),
  ).toEqual([
    `${file}::external-id-write::Writer`,
    `${file}::external-id-write::Writer/row`,
    `${file}::external-id-write::Writer/save`,
    `${file}::external-id-write::writer/save`,
  ]);
});
