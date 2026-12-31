import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { applyBilingualEdits } from "@/api/lib/bilingual/apply-edits";
import {
  inspectDocxComments,
  resolveDocxToFinal,
} from "@/api/lib/document-translation/docx-review";
import {
  compareScannedDocx,
  createBilingualDocxFromScanned,
  resolveScannedTrackedChanges,
} from "@/api/lib/file-scan/document-parsers";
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

test("bilingual creation refuses grouped shapes", async () => {
  expect(
    await rejectionOf(
      createBilingualDocxFromScanned(await grouped(), {
        targetStyleSuffix: "cs",
        borders: "none",
      }),
    ),
  ).toMatchObject({
    message: "This Word document can only be opened for reading.",
  });
});
test("a best-effort redline refuses grouped pictures on either side", async () => {
  const picture = await grouped();
  const plain = testDocxFile(
    await minimalDocx("<w:p><w:r><w:t>Lease</w:t></w:r></w:p>"),
  );
  for (const [base, target] of [
    [picture, plain],
    [plain, picture],
    [picture, picture],
  ] as const) {
    const result = await compareScannedDocx(base, target, {
      author: "Editor",
      timestamp: "2026-01-01T00:00:00Z",
      revisionFormat: "folio-exact",
      granularity: "word",
      onUnverified: "emit",
    });
    expect(result.isErr() && result.error._tag).toBe("CompareDocxApplyError");
  }
});
