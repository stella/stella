import { panic, Result } from "better-result";
import { expect, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";

import { compareDocxBuffers } from "@/api/handlers/documents/compare";
import { resolveScannedTrackedChanges } from "@/api/lib/file-scan/document-parsers";
import { logger } from "@/api/lib/observability/logger";
import { customXmlChange } from "@/api/tests/helpers/docx-with-kept-changes";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

const JOIN = "A facing insertion is a pending change with joins.";
const source = async () =>
  testScannedFile({
    mimeType: DOCX_MIME_TYPE,
    bytes: new Uint8Array(
      await minimalDocx(
        '<w:p><w:r><w:t>Kept</w:t></w:r><w:ins w:id="1" w:author="Reviewer"><w:r><w:t>Inserted</w:t></w:r></w:ins></w:p><w:p><w:ins w:id="2" w:author="Reviewer"><w:r><w:t>Second</w:t></w:r></w:ins></w:p>',
      ),
    ).buffer,
  });

// Two review-history marks separated by a hyperlink, then a plain insertion.
// folio PR #5155 covers this combination.
const joined = `<w:p xmlns:folio="urn:stella:folio:review-history:1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:hyperlink r:id="rId9"><w:ins w:id="2" folio:splitResolutionJoins='{"version":2,"value":{"piece":0,"pieces":1,"joins":{"before":0,"after":0,"remove":3}}}'><w:bookmarkStart w:id="77" w:name="L1"/></w:ins></w:hyperlink>
  <w:ins w:id="9" w:author="Reviewer 1" w:date="2026-03-04T05:00:01Z" folio:splitResolutionJoins='{"version":2,"value":{"piece":0,"pieces":2,"joins":{"before":3,"after":2,"remove":0}}}'/>
  <w:ins w:id="0" w:author="Reviewer 1" w:date="2026-03-04T05:00:01Z" folio:splitResolutionJoins='{"version":2,"value":{"piece":1,"pieces":2}}'><w:t>a</w:t></w:ins>
  <w:ins w:id="3"><w:bookmarkStart w:id="1" w:name="Z1"/></w:ins>
</w:p>`;

test.each([false, true])(
  "reopening joined insertions counts only kept changes (kept: %s)",
  async (kept) => {
    const extra = kept ? `<w:p>${customXmlChange(12, "Kept")}</w:p>` : "";
    const bytes = new Uint8Array(await minimalDocx(joined + extra)).buffer;
    const initial = await FolioDocxReviewer.fromBuffer(bytes);
    expect(() => initial.rejectAll()).toThrow(JOIN);
    const result = await resolveScannedTrackedChanges(
      testScannedFile({ mimeType: DOCX_MIME_TYPE, bytes }),
      "reject",
    );
    const saved = await FolioDocxReviewer.fromBuffer(result.file.bytes);
    expect(saved.getChanges()).toHaveLength(kept ? 1 : 0);
    expect(result.unresolved).toEqual(
      kept ? [expect.objectContaining({ reason: "unsupported" })] : [],
    );
  },
);

test("a joined insertion is retried from the original input and verified after serialization", async () => {
  const file = await source();
  const log = spyOn(logger, "warn").mockImplementation(() => undefined);
  const single = spyOn(FolioDocxReviewer.prototype, "rejectChange");
  const all = spyOn(
    FolioDocxReviewer.prototype,
    "rejectAll",
  ).mockImplementationOnce(function (this: FolioDocxReviewer) {
    this.acceptAll();
    return panic(JOIN);
  });
  try {
    const output = await resolveScannedTrackedChanges(file, "reject");
    const saved = await FolioDocxReviewer.fromBuffer(output.file.bytes);
    expect(saved.getChanges()).toHaveLength(0);
    expect(
      saved
        .snapshot()
        .blocks.filter(isFolioAIContentBlock)
        .map((block) => block.text)
        .join(""),
    ).toBe("Kept");
    expect(single).toHaveBeenCalledTimes(2);
    expect(all).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      "document_comparison.individual_rejection",
    );
    expect(
      (await FolioDocxReviewer.fromBuffer(file.bytes)).getChanges(),
    ).toHaveLength(2);
  } finally {
    all.mockRestore();
    single.mockRestore();
    log.mockRestore();
  }
});

test.each([JOIN, "Other failure"])(
  "a failed decision returns the existing comparison guidance for %s",
  async (message) => {
    const file = await source();
    const all = spyOn(
      FolioDocxReviewer.prototype,
      "rejectAll",
    ).mockImplementationOnce(() => panic(message));
    const single = spyOn(
      FolioDocxReviewer.prototype,
      "rejectChange",
    ).mockReturnValue(false);
    try {
      const result = await compareDocxBuffers({
        author: "Reviewer",
        base: { file, trackedChanges: "reject" },
        target: { file, trackedChanges: "keep" },
        granularity: "word",
        mode: "strict",
        signal: new AbortController().signal,
        timestamp: "2026-01-01T00:00:00Z",
      });
      expect(Result.isError(result) && result.error).toMatchObject({
        code: "tracked_change_resolution_failed",
        hint: expect.stringContaining("keep"),
      });
      expect(single).toHaveBeenCalledTimes(message === JOIN ? 2 : 0);
    } finally {
      all.mockRestore();
      single.mockRestore();
    }
  },
);
