import { expect, test } from "bun:test";

import { applyBilingualEdits } from "@/api/lib/bilingual/apply-edits";
import {
  inspectDocxComments,
  resolveDocxToFinal,
} from "@/api/lib/document-translation/docx-review";
import { resolveScannedTrackedChanges } from "@/api/lib/file-scan/document-parsers";
import { folioTemplatePlanEngine } from "@/api/lib/templates/house-style/folio-engine";
import { GROUPED_PICTURE, minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";

const grouped = async () => testDocxFile(await minimalDocx(GROUPED_PICTURE));
test("bilingual edits refuse grouped shapes", async () => {
  const result = await applyBilingualEdits(await grouped(), [], {
    type: "plain",
    translated: new Map(),
  });
  expect(result.isErr()).toBe(true);
});
test("translation can inspect a grouped document but cannot rewrite its final view", async () => {
  const file = await grouped();
  expect((await inspectDocxComments(file)).isOk()).toBe(true);
  expect((await resolveDocxToFinal(file)).isErr()).toBe(true);
});
test("comparison refuses to flatten tracked changes in grouped documents", async () => {
  expect(
    (await resolveScannedTrackedChanges(await grouped(), "accept")).isErr(),
  ).toBe(true);
});
test("a template plan refuses grouped shapes before applying the plan", async () => {
  const result = await folioTemplatePlanEngine.apply({
    source: await minimalDocx(GROUPED_PICTURE),
    template: await minimalDocx("<w:p/>"),
    plan: {
      version: 1,
      sourceSha256: "",
      templateSha256: "",
      body: [],
      omit: [],
    },
    fillerStrings: [],
  });
  expect(result.isErr() && result.error.reason).toBe("unsupported-content");
});
