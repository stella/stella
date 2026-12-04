import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  DECISION_TEXT_PROCESSING_MODULES,
  DECISION_TEXT_SURFACES,
} from "./decision-text-surfaces";
import type { DecisionTextSurface } from "./decision-text-surfaces";
import * as publisherSummary from "./publisher-summary";
import { PUBLISHER_METADATA_TEXT_ACCESSORS } from "./publisher-summary";

const apiSrc = path.resolve(import.meta.dir, "../..");

/** A decision's text columns, and the owned reads of what is derived from them. */
const TEXT_READ_PATTERNS = [
  /\b(?:publishedCaseLawDecisions|caseLawDecisions|unredactedCaseLawDecisions)\.(?:fulltext|documentAst|textS3Key|astS3Key|normalizedS3Key|sections|analysis)\b/u,
  // The citing sentence, as a column or interpolated through an alias.
  /\bcaseLawProvisionCitations\.sentenceText\b|\$\{\s*\w+\.sentenceText\s*\}/u,
  // Publisher text read out of `metadata`, by any accessor of the one list.
  new RegExp(`\\b(?:${PUBLISHER_METADATA_TEXT_ACCESSORS.join("|")})\\(`, "u"),
  /\breadDecisionAnalysisAst\(|\breadDecisionVersionedPayloads?\(/u,
];
/** Raw SQL over the decision views that names a text column. */
const DECISION_VIEW_PATTERN =
  /\bcase_law_(?:published|unredacted)_decisions\b/u;
const RAW_TEXT_COLUMN_PATTERN =
  /\bd\.(?:fulltext|document_ast|text_s3_key|ast_s3_key|normalized_s3_key|sections|analysis)\b/u;

const isCensusSource = (file: string) =>
  !file.endsWith(".test.ts") &&
  !file.startsWith("tests/") &&
  !file.includes("/tests/") &&
  !file.startsWith("scripts/") &&
  !file.startsWith("db/schema/");

/** An engine page asked for excerpts, in a module that hydrates decisions. */
const ENGINE_EXCERPT_PATTERN = /\bsnippetFields:\s*\[/u;
const DECISION_HYDRATION_PATTERN = /\bpublishedCaseLawDecisions\b/u;

const readsDecisionText = (source: string) =>
  TEXT_READ_PATTERNS.some((pattern) => pattern.test(source)) ||
  (DECISION_VIEW_PATTERN.test(source) &&
    RAW_TEXT_COLUMN_PATTERN.test(source)) ||
  (ENGINE_EXCERPT_PATTERN.test(source) &&
    DECISION_HYDRATION_PATTERN.test(source));

const textReadingModules = async (): Promise<string[]> => {
  const found: string[] = [];
  for await (const file of new Glob("**/*.ts").scan(apiSrc)) {
    if (!isCensusSource(file)) {
      continue;
    }
    if (readsDecisionText(await readFile(path.join(apiSrc, file), "utf-8"))) {
      found.push(file);
    }
  }
  return found.toSorted();
};

const surfaces: readonly DecisionTextSurface[] = DECISION_TEXT_SURFACES;

const registeredModules = (): string[] => [
  ...surfaces.flatMap((surface) => surface.modules),
  ...DECISION_TEXT_PROCESSING_MODULES,
];

describe("decision text surfaces", () => {
  test("every module that reads a decision's text is registered once", async () => {
    const registered = registeredModules();
    const census = await textReadingModules();

    expect(census.filter((file) => !registered.includes(file))).toEqual([]);
    expect(
      registered.filter((file, index) => registered.indexOf(file) !== index),
    ).toEqual([]);
    // A module that stopped reading the text leaves the registry with it.
    expect(registered.filter((file) => !census.includes(file))).toEqual([]);
  });

  // A probed surface is covered by the probe map's type; these name a test elsewhere.
  test("every surface proven elsewhere names a test that exists", async () => {
    const unproven: string[] = [];
    for (const surface of surfaces) {
      if (surface.state !== "fenced" || surface.provenBy === undefined) {
        continue;
      }
      const proof = await readFile(
        path.join(apiSrc, surface.provenBy.file),
        "utf-8",
      );
      if (!proof.includes(surface.provenBy.test)) {
        unproven.push(surface.key);
      }
    }
    expect(unproven).toEqual([]);
  });

  test("the census matches every metadata text accessor the owner exports", () => {
    const exported = Object.entries(publisherSummary)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .toSorted();
    expect(exported).toEqual(PUBLISHER_METADATA_TEXT_ACCESSORS.toSorted());
  });

  test("surface keys are unique", () => {
    const keys = surfaces.map((surface) => surface.key);
    expect(keys.filter((key, index) => keys.indexOf(key) !== index)).toEqual(
      [],
    );
  });

  test("every open surface states why", () => {
    expect(
      surfaces.filter(
        (surface) =>
          surface.state === "expected-open" && surface.reason.trim() === "",
      ),
    ).toEqual([]);
  });
});
