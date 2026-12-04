import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const RULE = "no-eager-message-catalog";

test("rejects every load of a web catalog but the English shell", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'import en from "@/i18n/langs/en.json";',
        'import billing from "@/i18n/namespaces/en/billing.json";',
        'import csCore from "@/i18n/namespaces/cs/core.json";',
        'const cs = import("@/i18n/langs/cs.json");',
        'const chat = import("../namespaces/de/chat.json");',
        'import shell from "@/i18n/namespaces/en/core.json";',
        'import type types from "@/i18n/langs/en.json";',
        'import citation from "@/components/docx/citation-check/i18n/langs/en.json";',
      ].join("\n"),
      { cwd: "scratch", sourcePath: "apps/web/src/i18n/planted.ts" },
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("the generated loader module may import every catalog", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const cs = async () => (await import("../namespaces/cs/chat.json")).default;',
        'const en = async () => (await import("../namespaces/en/billing.json")).default;',
      ].join("\n"),
      {
        cwd: "scratch",
        sourcePath: "apps/web/src/i18n/langs/loaders.gen.ts",
      },
    ),
  ).toEqual([]);
});
