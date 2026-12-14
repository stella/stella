import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const PLUGIN = "no-direct-cli-transport";
const RULE = "no-direct-cli-transport";
const COMMAND_FILE = "packages/cli/src/commands/library-import.ts";

test("flags api-fetch imports, apiFetch calls, and direct fetch calls in CLI commands", async () => {
  expect(
    await lintSingleRule(
      RULE,
      `import { apiFetch } from "../api-fetch.js";
export const run = async () => {
  await apiFetch("https://api.example.test/v1/library");
  await fetch("https://api.example.test/v1/library");
  await globalThis.fetch("https://api.example.test/v1/library");
  await globalThis["fetch"]("https://api.example.test/v1/library");
};`,
      { plugin: PLUGIN, sourcePath: COMMAND_FILE },
    ),
  ).toEqual([1, 3, 4, 5, 6]);
});

test("allows type-only imports and MCP capability helpers in CLI commands", async () => {
  expect(
    await lintSingleRule(
      RULE,
      `import type { apiFetch } from "../api-fetch.js";
declare const invokeCapabilityTool: (name: string) => Promise<unknown>;
export type FetchFn = typeof apiFetch;
export const run = async () => await invokeCapabilityTool("library.search");`,
      { plugin: PLUGIN, sourcePath: COMMAND_FILE },
    ),
  ).toEqual([]);
});

test("allows direct HTTP transport inside sanctioned CLI transport owners", async () => {
  const source = `import { apiFetch } from "./api-fetch.js";
export const run = async () => {
  await apiFetch("https://api.example.test/mcp");
  await fetch("https://storage.example.test/presigned");
};`;
  const [mcpClient, uploadDoc, commandFile] = await Promise.all([
    lintSingleRule(RULE, source, {
      plugin: PLUGIN,
      sourcePath: "packages/cli/src/mcp-client.ts",
    }),
    lintSingleRule(RULE, source, {
      plugin: PLUGIN,
      sourcePath: "packages/cli/src/upload-document.ts",
    }),
    lintSingleRule(RULE, source, {
      plugin: PLUGIN,
      sourcePath: COMMAND_FILE,
    }),
  ]);
  expect(mcpClient).toEqual([]);
  expect(uploadDoc).toEqual([]);
  expect(commandFile).toEqual([1, 3, 4]);
});
