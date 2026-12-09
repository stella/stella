import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { DEFERRED_DOCUMENT_ADAPTER_KEYS } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { DecisionDocumentAst } from "@stll/legal-ast/document-ast";

import { isDeferredDocumentFetchable } from "@/api/handlers/case-law/decisions/document-on-demand";
import {
  containPayloadUnavailable,
  resolveDocumentState,
} from "@/api/handlers/case-law/decisions/get";
import { readServedDecisionAst } from "@/api/handlers/case-law/decisions/served-ast";
import { readServedDecisionText } from "@/api/handlers/case-law/decisions/served-text";
import * as captureModule from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import { CorpusMemberTombstonedError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";

// The packed read path rejects a member it does not serve with its typed
// error, which `readCorpusPayloadOrFallback` sees through the
// `Result.tryPromise` wrapper.
const unserved = async (): Promise<never> =>
  await Promise.reject(
    new CorpusMemberTombstonedError({
      message: "Fixture member is not served",
      location: "pack:fixture:0:1",
      refusal: "erased",
    }),
  );

const rowText = "Synthetic row text.";

const rowAst = (): DecisionDocumentAst => ({
  version: 1,
  source: {
    system: "test",
    documentId: "decision",
    webUrl: "https://example.test/decision",
    printUrl: "",
  },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "paragraph-1",
      anchorId: "p-1",
      type: "paragraph",
      inlines: [{ type: "text", text: rowText }],
      plainText: rowText,
    },
  ],
});

const decisionId = createSafeId<"caseLawDecision">();

const recordReports = () => ({
  logged: spyOn(logger, "error").mockImplementation(() => undefined),
  captured: spyOn(captureModule, "captureObservedError").mockImplementation(
    () => undefined,
  ),
});

afterEach(() => {
  mock.restore();
});

const readUnservedText = async () =>
  await containPayloadUnavailable(
    async () =>
      await readServedDecisionText({
        availability: { redactedAt: null, textWithdrawnAt: null },
        textS3Key: "text-key",
        contentHash: "content-hash",
        decisionId,
        corpusReadEnabled: true,
        readStore: unserved,
        readRow: async () => await Promise.resolve(rowText),
      }),
    decisionId,
  );

describe("decision read of a member the store does not serve", () => {
  test("the text read yields no payload, an unavailable read and no report", async () => {
    const reports = recordReports();
    expect(await readUnservedText()).toEqual({
      payload: null,
      unavailable: true,
    });
    expect(reports.captured).not.toHaveBeenCalled();
  });

  test("the document read yields no payload, an unavailable read and no report", async () => {
    const reports = recordReports();
    const read = await containPayloadUnavailable(
      async () =>
        await readServedDecisionAst({
          availability: { redactedAt: null, textWithdrawnAt: null },
          astS3Key: "ast-key",
          contentHash: "content-hash",
          pgAst: rowAst(),
          decisionId,
          corpusReadEnabled: true,
          readStore: unserved,
        }),
      decisionId,
    );
    expect(read).toEqual({ payload: null, unavailable: true });
    expect(reports.captured).not.toHaveBeenCalled();
  });

  test("the deferred read reports a failed read and fetches nothing", async () => {
    recordReports();
    const text = await readUnservedText();
    const state = await resolveDocumentState({
      hasReadableDocument: text.payload !== null,
      corpusPayloadUnavailable: text.unavailable,
      documentUrl: "https://example.test/decision",
      corpusServed: true,
      contentHash: "content-hash",
      pgAstPresent: false,
      resolvedFulltext: text.payload,
      readTextColumnWritten: async () => await Promise.resolve(true),
    });
    expect(state).toEqual({
      documentPending: true,
      documentReadFailed: true,
      documentUnavailable: false,
    });
    for (const adapterKey of DEFERRED_DOCUMENT_ADAPTER_KEYS) {
      expect(
        isDeferredDocumentFetchable({
          adapterKey,
          documentUrl: "https://example.test/decision",
          documentPending: state.documentPending,
          documentReadFailed: state.documentReadFailed,
        }),
      ).toBe(false);
    }
  });
});
