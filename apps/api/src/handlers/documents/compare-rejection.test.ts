import { Panic, panic, Result } from "better-result";
import { expect, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";

import { compareDocxBuffers } from "@/api/handlers/documents/compare";
import {
  compareScannedDocx,
  resolveScannedTrackedChanges,
} from "@/api/lib/file-scan/document-parsers";
import { logger } from "@/api/lib/observability/logger";
import * as observation from "@/api/lib/observability/observe-failure";
import { withTimeout } from "@/api/lib/with-timeout";
import {
  customXmlChange,
  docxWithKeptChanges,
} from "@/api/tests/helpers/docx-with-kept-changes";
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
    expect(initial.rejectAll()).toMatchObject({
      resolved: 3,
      skipped: kept ? [{ id: 12, reason: "unsupported" }] : [],
    });
    const result = await resolveScannedTrackedChanges(
      testScannedFile({ mimeType: DOCX_MIME_TYPE, bytes }),
      "reject",
    );
    if (Result.isError(result)) {
      throw result.error;
    }
    const saved = await FolioDocxReviewer.fromBuffer(result.value.file.bytes);
    expect(saved.getChanges()).toHaveLength(kept ? 1 : 0);
    expect(result.value.unresolved).toEqual(
      kept ? [expect.objectContaining({ type: "unsupported" })] : [],
    );
  },
);

test("a joined insertion is retried from the original input and verified after serialization", async () => {
  const file = await source();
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
    if (Result.isError(output)) {
      throw output.error;
    }
    const saved = await FolioDocxReviewer.fromBuffer(output.value.file.bytes);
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
    expect(
      (await FolioDocxReviewer.fromBuffer(file.bytes)).getChanges(),
    ).toHaveLength(2);
  } finally {
    all.mockRestore();
    single.mockRestore();
  }
});

test.each([JOIN, "Other failure"])(
  "a failed decision returns the existing comparison guidance for %s",
  async (message) => {
    const file = await source();
    const original = new Panic({ message });
    const log = spyOn(logger, "warn").mockImplementation(() => undefined);
    const report = spyOn(observation, "observeFailure").mockImplementation(
      () => undefined,
    );
    const all = spyOn(
      FolioDocxReviewer.prototype,
      "rejectAll",
    ).mockImplementationOnce(() => {
      throw original;
    });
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
      expect(report.mock.calls[0]?.[0]).toBe(original);
      expect(single).toHaveBeenCalledTimes(message === JOIN ? 2 : 0);
      if (message === JOIN) {
        expect(log).toHaveBeenCalledWith(
          "document_comparison.individual_rejection",
        );
      } else {
        expect(log).not.toHaveBeenCalledWith(
          "document_comparison.individual_rejection",
        );
      }
    } finally {
      log.mockRestore();
      report.mockRestore();
      all.mockRestore();
      single.mockRestore();
    }
  },
);

test("a second engine failure returns the original refusal to the caller", async () => {
  const file = await source();
  const original = new Panic({ message: JOIN });
  const all = spyOn(
    FolioDocxReviewer.prototype,
    "rejectAll",
  ).mockImplementationOnce(() => {
    throw original;
  });
  const single = spyOn(
    FolioDocxReviewer.prototype,
    "rejectChange",
  ).mockImplementationOnce(() => panic("Individual rejection failed"));
  try {
    const result = await resolveScannedTrackedChanges(file, "reject");
    expect(Result.isError(result) && result.error).toBe(original);
    expect(single).toHaveBeenCalledTimes(1);
  } finally {
    single.mockRestore();
    all.mockRestore();
  }
});

test("a refusal is reported before the other input finishes opening", async () => {
  const file = await source();
  const original = new Panic({ message: JOIN });
  const report = spyOn(observation, "observeFailure").mockImplementation(
    () => undefined,
  );
  const pending = Promise.withResolvers<never>();
  try {
    const result = await compareDocxBuffers(
      {
        author: "Reviewer",
        base: { file, trackedChanges: "reject" },
        target: { file, trackedChanges: "accept" },
        granularity: "word",
        mode: "strict",
        signal: new AbortController().signal,
        timestamp: "2026-01-01T00:00:00Z",
      },
      {
        compareDocx: compareScannedDocx,
        withTimeout,
        applyDisposition: async (_, disposition) =>
          disposition === "reject"
            ? Result.err(original)
            : await pending.promise,
      },
    );
    expect(Result.isError(result) && result.error.code).toBe(
      "tracked_change_resolution_failed",
    );
    expect(report.mock.calls[0]?.[0]).toBe(original);
  } finally {
    pending.reject(new Error("Second input stopped"));
    report.mockRestore();
  }
});

test("a disposition that refuses after the comparison deadline is not reported", async () => {
  const file = await source();
  const report = spyOn(observation, "observeFailure").mockImplementation(
    () => undefined,
  );
  const finished = Promise.withResolvers<undefined>();
  let expire: () => void = () => undefined;
  try {
    const result = await compareDocxBuffers(
      {
        author: "Reviewer",
        base: { file, trackedChanges: "reject" },
        target: { file, trackedChanges: "accept" },
        granularity: "word",
        mode: "strict",
        signal: new AbortController().signal,
        timestamp: "2026-01-01T00:00:00Z",
      },
      {
        compareDocx: compareScannedDocx,
        withTimeout: async (operation, options) =>
          await withTimeout(
            async (signal) => {
              try {
                return await operation(signal);
              } finally {
                finished.resolve(undefined);
              }
            },
            {
              ...options,
              scheduleTimeout: (fire) => {
                expire = fire;
                return () => undefined;
              },
            },
          ),
        applyDisposition: async (_, disposition) => {
          if (disposition === "reject") {
            expire();
          }
          return Result.err(new Panic({ message: JOIN }));
        },
      },
    );
    expect(Result.isError(result) && result.error.code).toBe("timeout");
    await finished.promise;
    expect(report).not.toHaveBeenCalled();
  } finally {
    report.mockRestore();
  }
});

test("rejection restores a moved sentence once at its original place", async () => {
  const stamp = 'w:author="Reviewer" w:date="2026-03-04T05:00:01Z"';
  const move = `<w:p><w:moveFromRangeStart w:id="14" w:name="move1" ${stamp}/><w:moveFrom w:id="15" ${stamp}><w:r><w:t>Moved.</w:t></w:r></w:moveFrom><w:moveFromRangeEnd w:id="14"/></w:p>
 <w:p><w:r><w:t>Between.</w:t></w:r></w:p>
 <w:p><w:moveToRangeStart w:id="16" w:name="move1" ${stamp}/><w:moveTo w:id="17" ${stamp}><w:r><w:t>Moved.</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="16"/></w:p>`;
  const bytes = new Uint8Array(await minimalDocx(joined + move)).buffer;
  const initial = await FolioDocxReviewer.fromBuffer(bytes);
  expect(initial.rejectAll()).toMatchObject({ resolved: 5, skipped: [] });
  const result = await resolveScannedTrackedChanges(
    testScannedFile({ mimeType: DOCX_MIME_TYPE, bytes }),
    "reject",
  );
  if (Result.isError(result)) {
    throw result.error;
  }
  const saved = await FolioDocxReviewer.fromBuffer(result.value.file.bytes);
  expect(saved.getChanges()).toHaveLength(0);
  expect(
    saved
      .snapshot()
      .blocks.filter(isFolioAIContentBlock)
      .map((block) => block.text)
      .join(""),
  ).toBe("Moved.Between.");
});

test.each([
  {
    name: "caller cancellation",
    signal: AbortSignal.abort(),
    code: "tracked_change_resolution_failed",
  },
  {
    name: "overall deadline",
    signal: AbortSignal.abort(
      new DOMException("Deadline reached", "TimeoutError"),
    ),
    code: "timeout",
  },
])(
  "comparison handles $name without reporting a document error",
  async ({ signal, code }) => {
    const file = await source();
    const report = spyOn(observation, "observeFailure").mockImplementation(
      () => undefined,
    );
    try {
      const result = await compareDocxBuffers({
        author: "Reviewer",
        base: { file, trackedChanges: "reject" },
        target: { file, trackedChanges: "keep" },
        granularity: "word",
        mode: "strict",
        signal,
        timestamp: "2026-01-01T00:00:00Z",
      });
      expect(Result.isError(result) && result.error.code).toBe(code);
      expect(report).not.toHaveBeenCalled();
    } finally {
      report.mockRestore();
    }
  },
);

test.each(["accept", "reject"] as const)(
  "the saved bytes determine the remaining count after %s",
  async (resolution) => {
    const file = await source();
    const write = spyOn(
      FolioDocxReviewer.prototype,
      "toBuffer",
    ).mockResolvedValue(file.bytes);
    try {
      const output = await resolveScannedTrackedChanges(file, resolution);
      if (Result.isError(output)) {
        throw output.error;
      }
      expect(output.value.unresolved).toHaveLength(2);
    } finally {
      write.mockRestore();
    }
  },
);

// folio PR #5153: drop this specific regression case when the engine
// removes the last unreferenced note together with its rejected reference.
test("rejection counts the insertion left in the saved last footnote", async () => {
  const bytes = await docxWithKeptChanges({
    term: "May",
    keptChanges: false,
    insertedFootnote: true,
  });
  const initial = await FolioDocxReviewer.fromBuffer(bytes);
  expect(initial.rejectAll()).toMatchObject({ resolved: 3, skipped: [] });
  expect(initial.getChanges()).toHaveLength(0);
  const output = await resolveScannedTrackedChanges(
    testScannedFile({ mimeType: DOCX_MIME_TYPE, bytes }),
    "reject",
  );
  if (Result.isError(output)) {
    throw output.error;
  }
  expect(output.value.unresolved).toMatchObject([
    { type: "insertion", part: { type: "story", story: { type: "footnote" } } },
  ]);
});
