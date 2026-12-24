import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (value: string) =>
  await lintSingleRule(
    "no-raw-e2e-mcp-call",
    `declare const origin: string, name: string;\nexport const url = ${value};`,
  );

test.each([
  '"http://localhost:3001/mcp"',
  '"http://localhost:3001/mcp/"',
  `\`\${origin}/mcp\``,
])("rejects the endpoint however it is written: %s", async (value) => {
  expect(await lint(value)).toEqual([2]);
});

test.each([
  '"/v1/mcp/connectors"',
  'import("../helpers/mcp")',
  '"@stll/api-contract/mcp-web-handoff"',
  `\`\${origin}/mcp/\${name}\``,
])("accepts a longer address: %s", async (value) => {
  expect(await lint(value)).toEqual([]);
});

test("accepts importing the owner without its extension", async () => {
  expect(
    await lintSingleRule(
      "no-raw-e2e-mcp-call",
      'import { callMcpTool } from "../helpers/mcp";\nexport { refusedMcpTool } from "../helpers/mcp";\nexport const call = callMcpTool;',
    ),
  ).toEqual([]);
});
