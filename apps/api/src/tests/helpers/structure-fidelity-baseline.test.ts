import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { rejectionOf } from "@stll/property-testing/rejection";

import { updateStructureFidelityBaseline } from "../../../scripts/update-structure-fidelity-baseline";
import {
  assertStructureFidelityBaselineHistory,
  structureFidelityDrift,
} from "./structure-fidelity-baseline";
import type {
  STRUCTURE_FIDELITY_BASELINE_PATH,
  StructureFidelityCensus,
} from "./structure-fidelity-baseline";
import { structureFidelityRepositoryRoot } from "./structure-fidelity-census";

const finding = {
  rule: "sentence-cut",
  anchorId: "p1",
  excerpt: "Text continues",
} as const;
const census = (
  rows: StructureFidelityCensus[string][string],
): StructureFidelityCensus => ({
  source: { fixture: rows },
});

test("finding identity detects equal-count replacements and duplicate growth", () => {
  const before = census([finding]);
  // Re-minted anchors move no finding: identity is fixture, rule and text.
  expect(
    structureFidelityDrift({
      actual: census([{ ...finding, anchorId: "x0123456789" }]),
      expected: before,
    }),
  ).toEqual({ added: [], stale: [] });
  for (const replacement of [
    { ...finding, excerpt: "Different text" },
    { ...finding, rule: "page-number-block" as const },
  ]) {
    const drift = structureFidelityDrift({
      actual: census([replacement]),
      expected: before,
    });
    expect(drift.added).toHaveLength(1);
    expect(drift.stale).toHaveLength(1);
  }
  expect(
    structureFidelityDrift({
      actual: census([finding, finding]),
      expected: before,
    }).added,
  ).toHaveLength(1);
  expect(
    structureFidelityDrift({ actual: census([]), expected: before }).stale,
  ).toHaveLength(1);
  expect(structureFidelityDrift({ actual: before, expected: before })).toEqual({
    added: [],
    stale: [],
  });
});

test("census roots decode spaces, Unicode and URL-significant characters", () => {
  const root = path.resolve("fixture root č # percent%");
  const module = path.join(
    root,
    "apps/api/src/tests/helpers/structure-fidelity-census.ts",
  );
  expect(structureFidelityRepositoryRoot(pathToFileURL(module).href)).toBe(
    root + path.sep,
  );
});

test("updater rejects working-file growth and committed growth, preserving the baseline", async () => {
  const root = mkdtempSync(
    path.join(import.meta.dir, "../../../../../.fidelity-history-"),
  );
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  const baselinePath = path.join(
    root,
    "apps/api/src/handlers/case-law/ingestion/parsers/structure-fidelity-baseline.json" satisfies typeof STRUCTURE_FIDELITY_BASELINE_PATH,
  );
  const write = (findings: StructureFidelityCensus) => {
    writeFileSync(
      baselinePath,
      JSON.stringify({ comment: "fixture", findings }),
    );
  };
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
  };
  try {
    git("init", "--initial-branch=main");
    mkdirSync(path.dirname(baselinePath), { recursive: true });
    write(census([finding]));
    commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const growth = census([finding, { ...finding, anchorId: "p2" }]);
    write(growth);
    const edited = readFileSync(baselinePath, "utf-8");
    expect(
      await rejectionOf(
        updateStructureFidelityBaseline({
          repositoryRoot: root,
          baseRevision: "origin/main",
          collectCensus: async () => ({
            census: growth,
            documentedAdapters: new Set(["source"]),
            replayedSources: ["source"],
          }),
        }),
      ),
    ).toMatchObject({
      message: expect.stringContaining(
        "Structure-fidelity baseline cannot grow",
      ),
    });
    expect(readFileSync(baselinePath, "utf-8")).toBe(edited);
    commit();
    expect(() =>
      assertStructureFidelityBaselineHistory({
        repositoryRoot: root,
        baseRevision: "origin/main",
        findings: growth,
      }),
    ).toThrow("Structure-fidelity baseline cannot grow");
    await updateStructureFidelityBaseline({
      repositoryRoot: root,
      baseRevision: "origin/main",
      collectCensus: async () => ({
        census: census([]),
        documentedAdapters: new Set(["source"]),
        replayedSources: ["source"],
      }),
    });
    const baseline: { findings: unknown } = JSON.parse(
      readFileSync(baselinePath, "utf-8"),
    );
    expect(baseline.findings).toEqual(census([]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a page the base does not have brings first findings", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fidelity-new-page-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  const ingestion = "apps/api/src/handlers/case-law/ingestion";
  const put = (file: string, content: string | Uint8Array) => {
    const target = path.join(root, ingestion, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
  };
  const label = (file: string) =>
    `${file} (recorded document; census metadata)`;
  const portalLabel = (file: string) =>
    `${file} (recorded portal document; census metadata)`;
  const old = label("court/old.html.gz");
  const before: StructureFidelityCensus = { court: { [old]: [finding] } };
  const second = { ...finding, excerpt: "Another line continues" };
  const check = (fixtures: StructureFidelityCensus[string]) => () =>
    assertStructureFidelityBaselineHistory({
      repositoryRoot: root,
      baseRevision: "origin/main",
      findings: { court: fixtures },
    });
  const refusal = "Structure-fidelity baseline cannot grow";
  try {
    git("init", "--initial-branch=main");
    put("parsers/__fixtures__/court/old.html.gz", "the old page");
    put("parsers/__fixtures__/court/clean.html.gz", "a page with no finding");
    const served = new TextEncoder().encode("a page as served ".repeat(200));
    const stored = Bun.gzipSync(served, { level: 9 });
    const storedAgain = Bun.gzipSync(served, { level: 1 });
    expect(Buffer.from(storedAgain).equals(Buffer.from(stored))).toBe(false);
    put("parsers/__fixtures__/court/stored.html.gz", stored);
    put(
      "parsers/structure-fidelity-baseline.json",
      JSON.stringify({ comment: "fixture", findings: before }),
    );
    commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");

    put("parsers/__fixtures__/court/new.html.gz", "a page recorded now");
    put(
      "adapters/__fixtures__/court/new-portal.page.html.gz",
      "a portal page recorded now",
    );
    put("parsers/__fixtures__/court/renamed.html.gz", "the old page");
    put("adapters/__fixtures__/court/old.html.gz", "the old page, recaptured");
    put("parsers/__fixtures__/court/regzipped.html.gz", storedAgain);
    put("parsers/__fixtures__/court/unzipped.html", served);
    put(
      "parsers/__fixtures__/court/new-gzip.html.gz",
      Bun.gzipSync(new TextEncoder().encode("a compressed page recorded now")),
    );
    const added = label("court/new.html.gz");
    const addedPortal = portalLabel("court/new-portal.page.html.gz");

    // Uncommitted and committed, a new page may bring its findings.
    expect(
      check({ [old]: [finding], [added]: [finding], [addedPortal]: [finding] }),
    ).not.toThrow();
    commit();
    expect(
      check({
        [old]: [finding],
        [added]: [finding, second],
        [addedPortal]: [finding],
      }),
    ).not.toThrow();
    expect(
      check({ [label("court/new-gzip.html.gz")]: [finding] }),
    ).not.toThrow();

    // A page the base has only shrinks, beside a new page too, and a page
    // the base has with no finding is an existing page.
    expect(check({ [old]: [finding, second] })).toThrow(refusal);
    expect(check({ [old]: [finding, second], [added]: [finding] })).toThrow(
      refusal,
    );
    expect(check({ [label("court/clean.html.gz")]: [finding] })).toThrow(
      refusal,
    );
    put("parsers/__fixtures__/court/clean.html.gz", "recaptured since");
    expect(check({ [label("court/clean.html.gz")]: [finding] })).toThrow(
      refusal,
    );

    // An old page under another name is the old page, compressed again or
    // stored as served too, and a row that names no recorded file is not a
    // new page.
    for (const other of [
      label("court/renamed.html.gz"),
      label("court/regzipped.html.gz"),
      label("court/unzipped.html"),
      label("court/missing.html.gz"),
      "court/new.html.gz",
      "court/new.html.gz[0]",
      "conformance (synthetic field census)",
    ]) {
      expect(check({ [other]: [finding] }), other).toThrow(refusal);
    }

    // Each first finding is named in the baseline: one left out is growth
    // the guard reports.
    expect(
      structureFidelityDrift({
        actual: { court: { [added]: [finding, second] } },
        expected: { court: { [added]: [finding] } },
      }).added,
    ).toEqual([expect.stringContaining(second.excerpt)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
