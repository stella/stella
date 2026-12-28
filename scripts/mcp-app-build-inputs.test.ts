import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import {
  buildScriptModules,
  MCP_APP_BUILD_INPUTS,
  uncoveredMcpAppReads,
} from "./mcp-app-build-inputs";

const root = path.resolve(import.meta.dirname, "..");

const turboInputs = (): string[] => {
  const { tasks } = v.parse(
    v.object({
      tasks: v.object({
        "@stll/mcp-apps#build": v.object({ inputs: v.array(v.string()) }),
      }),
    }),
    Bun.JSONC.parse(readFileSync(path.join(root, "turbo.json"), "utf-8")),
  );
  return tasks["@stll/mcp-apps#build"].inputs;
};

test("the Turbo task reads every pattern of the local cache", () => {
  const prefix = "$TURBO_ROOT$/";
  const declared = turboInputs();
  const missing = MCP_APP_BUILD_INPUTS.filter(
    (pattern) =>
      !declared.includes(
        pattern.startsWith("!")
          ? `!${prefix}${pattern.slice(1)}`
          : `${prefix}${pattern}`,
      ) && !pattern.startsWith("!packages/mcp-apps/src/"),
  );
  expect(missing).toEqual([]);
});

test("the build scripts import nothing outside the declared inputs", async () => {
  const modules = await buildScriptModules(root);
  expect(modules).toContain("packages/mcp-apps/scripts/build-mcp-apps.ts");
  expect(modules.length).toBeGreaterThan(100);
  expect(uncoveredMcpAppReads(modules)).toEqual([]);
});

test("reads outside the inputs are reported, candidates beside them are not", () => {
  expect(
    uncoveredMcpAppReads([
      "apps/api/src/handlers/matters/read.ts",
      "packages/cli/src/index.ts",
      "packages/errors/dist/index.js",
    ]),
  ).toEqual([
    "apps/api/src/handlers/matters/read.ts",
    "packages/cli/src/index.ts",
    "packages/errors/dist/index.js",
  ]);
  expect(
    uncoveredMcpAppReads([
      // New files that would win module resolution over a declared one.
      "packages/errors/src/index.tsx",
      "apps/api/src/env-schema.tsx",
      "node_modules/valibot/dist/index.mjs",
      "packages/mcp-apps/src/shared/generated/style.css",
    ]),
  ).toEqual([]);
});
