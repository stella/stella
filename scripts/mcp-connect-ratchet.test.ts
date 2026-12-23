import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MCP_CONNECT_WEIGHT_DIRECTORY } from "../packages/scripts/src/generated-files";
import {
  assessMeasurements,
  openSourceTree,
  RATCHET_METRICS,
  scanTree,
} from "./ratchet";

const IDS = [
  "mcp-connect-characters",
  "mcp-connect-largest-tool-characters",
  "mcp-model-visible-tools",
  "mcp-model-visible-tokens",
];
const metrics = RATCHET_METRICS.filter(({ id }) => IDS.includes(id));

type Weight = { totalChars: number; modelVisibleTokens: number | null };

const measure = (weights: Record<string, Weight>) => {
  const root = mkdtempSync(path.join(tmpdir(), "mcp-connect-ratchet-"));
  try {
    const directory = path.join(root, MCP_CONNECT_WEIGHT_DIRECTORY);
    mkdirSync(directory, { recursive: true });
    for (const [name, weight] of Object.entries(weights)) {
      writeFileSync(
        path.join(directory, `${name}.json`),
        `${JSON.stringify({ name, ...weight })}\n`,
      );
    }
    return scanTree({ tree: openSourceTree(root), metrics }).snapshot;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const fileOf = (name: string) => `${MCP_CONNECT_WEIGHT_DIRECTORY}/${name}.json`;

const BASE = {
  read_thing: { totalChars: 300, modelVisibleTokens: 120 },
  search_things: { totalChars: 900, modelVisibleTokens: 400 },
  app_only: { totalChars: 50, modelVisibleTokens: null },
};

test("the per-tool files sum to the connect budget; no file holds a total", () => {
  expect(metrics.map(({ id }) => id).toSorted()).toEqual(IDS.toSorted());
  expect(measure(BASE)).toEqual({
    "mcp-connect-characters": {
      count: 1250,
      files: {
        [fileOf("app_only")]: 50,
        [fileOf("read_thing")]: 300,
        [fileOf("search_things")]: 900,
      },
    },
    "mcp-connect-largest-tool-characters": {
      count: 900,
      files: { [fileOf("search_things")]: 900 },
    },
    "mcp-model-visible-tools": {
      count: 2,
      files: { [fileOf("read_thing")]: 1, [fileOf("search_things")]: 1 },
    },
    "mcp-model-visible-tokens": {
      count: 520,
      files: { [fileOf("read_thing")]: 120, [fileOf("search_things")]: 400 },
    },
  });
});

test("text may move between tools; a larger surface needs funding", () => {
  const base = measure(BASE);
  expect(
    assessMeasurements({
      metrics,
      baseline: base,
      current: measure({
        ...BASE,
        read_thing: { totalChars: 400, modelVisibleTokens: 160 },
        search_things: { totalChars: 800, modelVisibleTokens: 360 },
      }),
    }).allowed,
  ).toBe(true);
  const grown = assessMeasurements({
    metrics,
    baseline: base,
    current: measure({
      ...BASE,
      new_tool: { totalChars: 10, modelVisibleTokens: 4 },
    }),
  });
  expect(grown.allowed).toBe(false);
  expect(
    grown.diffs
      .filter(({ status }) => status === "regressed")
      .map(({ id }) => id)
      .toSorted(),
  ).toEqual([
    "mcp-connect-characters",
    "mcp-model-visible-tokens",
    "mcp-model-visible-tools",
  ]);
});

test("a weight file that is not a count is refused, never read as zero", () => {
  expect(() =>
    measure({ broken: { totalChars: -1, modelVisibleTokens: null } }),
  ).toThrow("not a count");
});
