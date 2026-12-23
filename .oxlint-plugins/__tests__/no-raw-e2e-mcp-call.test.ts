import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

test("rejects the endpoint however it is written, and nothing longer", async () => {
  expect(
    await lintSingleRule(
      "no-raw-e2e-mcp-call",
      [
        "declare const origin: string, name: string;",
        "export const whole = 'http://localhost:3001/mcp';",
        `export const joined = \`\${origin}/mcp\`;`,
        "export const connectors = '/v1/mcp/connectors';",
        "export const module = '@stll/api-contract/mcp-web-handoff';",
        `export const handoff = \`\${origin}/mcp/\${name}\`;`,
      ].join("\n"),
    ),
  ).toEqual([2, 3]);
});
