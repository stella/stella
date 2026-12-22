import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  commitFiles,
  createOrigin,
  fixtureGit,
} from "./blobless-clone.test-support";
import {
  compareField,
  deltaDiffs,
  diffAll,
  readBaselineAge,
} from "./typecheck-baseline";

// timeout: Real Git commits alone took over six seconds on CI before the shallow clone and fetch.
test("baseline age is unavailable for shallow history and accurate for full history", () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "typecheck-age-git-"));
  try {
    const source = createOrigin(fixture);
    const baselineSha = commitFiles(
      source,
      {
        "scripts/typecheck-baseline.json": "{}\n",
      },
      Date.UTC(2025, 0, 15) / 1000,
    );
    commitFiles(source, { "unrelated.txt": "next commit\n" });
    const clone = path.join(fixture, "checkout");
    fixtureGit(fixture, [
      "clone",
      "--quiet",
      "--depth=1",
      `file://${source}`,
      clone,
    ]);
    expect(fixtureGit(clone, ["rev-parse", "--is-shallow-repository"])).toBe(
      "true",
    );
    expect(readBaselineAge(clone)).toBeNull();

    fixtureGit(clone, ["fetch", "--quiet", "--unshallow"]);
    expect(readBaselineAge(clone)).toEqual({
      sha: baselineSha.slice(0, 10),
      date: "2025-01-15",
      commits: 1,
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 20_000);

test("a change is compared with its merge base even when main has used the committed budget", () => {
  const committed = {
    api: { types: 1_000_000, instantiations: 8_000_000 },
    web: { types: 1_000_000, instantiations: 8_000_000 },
    "web-e2e": { types: 40_000, instantiations: 60_000 },
  } as const;
  const base = {
    api: { types: 1_100_000, instantiations: 9_000_000 },
    web: { types: 1_000_000, instantiations: 8_000_000 },
    "web-e2e": { types: 40_000, instantiations: 60_000 },
  } as const;
  const head = [
    {
      id: "api",
      counters: { types: 1_110_000, instantiations: 9_010_000 },
      context: "",
    },
    {
      id: "web",
      counters: { types: 1_000_000, instantiations: 8_000_000 },
      context: "",
    },
    {
      id: "web-e2e",
      counters: { types: 40_000, instantiations: 60_000 },
      context: "",
    },
  ] as const;

  expect(
    diffAll(head, committed).some((diff) => diff.status === "regressed"),
  ).toBe(true);
  expect(
    diffAll(head, base).filter((diff) => diff.status === "regressed"),
  ).toEqual([]);
});

test("the delta gate isolates a new explosion in one project and field", () => {
  const base = {
    api: { types: 1_000_000, instantiations: 8_000_000 },
    web: { types: 1_000_000, instantiations: 8_000_000 },
    "web-e2e": { types: 40_000, instantiations: 60_000 },
  } as const;
  const head = [
    {
      id: "api",
      counters: { types: 1_000_000, instantiations: 8_000_000 },
      context: "",
    },
    {
      id: "web",
      counters: { types: 1_010_000, instantiations: 16_000_000 },
      context: "",
    },
    {
      id: "web-e2e",
      counters: { types: 40_000, instantiations: 60_000 },
      context: "",
    },
  ] as const;

  expect(
    diffAll(head, base)
      .filter((diff) => diff.status === "regressed")
      .map((diff) => `${diff.id}.${diff.field}`),
  ).toEqual(["web.instantiations"]);
});

test("the per-change allowance uses the larger of percentage and floor", () => {
  expect(compareField("types", 1_050_000, 1_000_000)).toBe("ok");
  expect(compareField("types", 1_050_001, 1_000_000)).toBe("regressed");
  expect(compareField("types", 60_000, 40_000)).toBe("ok");
  expect(compareField("types", 60_001, 40_000)).toBe("regressed");
  expect(compareField("instantiations", 160_000, 60_000)).toBe("ok");
  expect(compareField("instantiations", 160_001, 60_000)).toBe("regressed");
});

test("a project new in the change is left to the committed budget", () => {
  const base = {
    api: { types: 1_000_000, instantiations: 8_000_000 },
    web: { types: 1_000_000, instantiations: 8_000_000 },
    "web-e2e": { types: 0, instantiations: 0 },
  } as const;
  const head = [
    {
      id: "api",
      counters: { types: 1_000_000, instantiations: 8_000_000 },
      context: "",
    },
    {
      id: "web-e2e",
      counters: { types: 40_000, instantiations: 60_000 },
      context: "",
    },
  ] as const;

  expect(deltaDiffs(head, base).map((diff) => diff.id)).toEqual(["api", "api"]);
  expect(
    diffAll(head, base).some(
      (diff) => diff.id === "web-e2e" && diff.status === "regressed",
    ),
  ).toBe(true);
});
