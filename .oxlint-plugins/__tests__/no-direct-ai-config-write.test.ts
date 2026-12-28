import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (
  source: string,
  sourcePath = "apps/api/src/handlers/organization-settings/example.ts",
) => lintSingleRule("no-direct-ai-config-write", source, { sourcePath });

test("rejects a stored AI configuration written outside its owner", async () => {
  expect(
    await lint(
      "export const cleared = { aiConfigEncrypted: null, aiConfigIv: null };",
    ),
  ).toEqual([1, 1]);
  expect(
    await lint(
      "declare const iv: Buffer;\nexport const next = { aiConfigIv: iv };",
    ),
  ).toEqual([2]);
});

test("allows read projections and the owner", async () => {
  expect(
    await lint(
      "declare const organizationSettings: { aiConfigIv: string };\nexport const read = [{ aiConfigIv: true }, { aiConfigIv: organizationSettings.aiConfigIv }];",
    ),
  ).toEqual([]);
  expect(
    await lint(
      "export const cleared = { aiConfigIv: null };",
      "apps/api/src/handlers/organization-settings/ai-config-revision.ts",
    ),
  ).toEqual([]);
});
