import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import {
  CACHE_LIMIT_MIB,
  cacheRoomProblems,
  mainCacheSaves,
} from "./main-cache-room";
import { CI_INSTALL_ACTION } from "./workflow-actions";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const actionSchema = v.object({
  runs: v.object({ steps: v.optional(v.array(v.unknown()), []) }),
});

const committed = (pattern: string) =>
  [...new Bun.Glob(pattern).scanSync({ cwd: ROOT, dot: true })].map((file) => ({
    file,
    source: Bun.YAML.parse(readFileSync(`${ROOT}/${file}`, "utf-8")),
  }));

test("every cache main saves is measured and all of them fit the limit", () => {
  const saves = [
    ...committed(".github/workflows/*.{yml,yaml}").flatMap(({ file, source }) =>
      // Dispatched benchmarks measure their own saves.
      file === ".github/workflows/manual-checks.yml"
        ? []
        : mainCacheSaves(file, source),
    ),
    ...committed(".github/actions/**/action.{yml,yaml}").flatMap(
      ({ file, source }) =>
        mainCacheSaves(file, {
          jobs: {
            composite: { steps: v.parse(actionSchema, source).runs.steps },
          },
        }),
    ),
  ];
  expect(cacheRoomProblems({ saves })).toEqual([]);
});

test("an unmeasured, a stale and an oversized cache are each named", () => {
  const install = {
    name: "Install",
    uses: CI_INSTALL_ACTION,
    with: { "cache-write": "save" },
  };
  const save = { name: "Save", uses: "actions/cache/save@fixture" };
  const restore = { name: "Restore", uses: "actions/cache/restore@fixture" };
  const saves = mainCacheSaves("file.yml", {
    jobs: { fixture: { steps: [install, restore, save] } },
  });
  expect(saves).toEqual(["file.yml#fixture#Install", "file.yml#fixture#Save"]);
  expect(
    cacheRoomProblems({
      saves,
      sizes: { "file.yml#fixture#Save": 1, "file.yml#fixture#Gone": 1 },
    }),
  ).toEqual([
    expect.stringContaining(
      "file.yml#fixture#Install saves a cache of unknown size",
    ),
    expect.stringContaining("file.yml#fixture#Gone is listed"),
  ]);
  expect(
    cacheRoomProblems({
      saves: ["large"],
      sizes: { large: CACHE_LIMIT_MIB },
    }).at(0),
  ).toContain(`${CACHE_LIMIT_MIB} MiB  large`);
});
