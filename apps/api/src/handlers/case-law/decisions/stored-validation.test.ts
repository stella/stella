import { Result } from "better-result";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { containPayloadUnavailable } from "@/api/handlers/case-law/decisions/get";
import { readServedDecisionAst } from "@/api/handlers/case-law/decisions/served-ast";
import * as captureModule from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import { readDecisionAnalysisAst } from "@/api/lib/case-law/decision-analysis";
import { createDecisionRowAstCache } from "@/api/lib/case-law/decision-row-ast-cache";
import { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import {
  parsePersistedCorpusAst,
  readCorpusForRecovery,
  readCorpusPayloadOrFallback,
} from "@/api/lib/legal-search/corpus-storage";
import { logger } from "@/api/lib/observability/logger";

// A text value is not the single-document wire shape the stored reader accepts.
const invalidStoredAst = "Synthetic private decision text";

const decisionId = createSafeId<"caseLawDecision">();

// A paragraph without the fields every block requires; valibot reports these
// inside union issues, relative to the block they belong to.
const missingBlockFields = { version: 1, blocks: [{ type: "paragraph" }] };

const validationFailureOf = (
  value: unknown,
  documentId?: string,
): StoredCorpusValidationError => {
  const parsed = Result.try({
    try: () => parsePersistedCorpusAst(value, documentId),
    catch: (error: unknown) => error,
  });
  if (parsed.isOk()) {
    return expect.unreachable("the stored payload unexpectedly parsed");
  }
  expect(parsed.error).toBeInstanceOf(StoredCorpusValidationError);
  if (!StoredCorpusValidationError.is(parsed.error)) {
    return expect.unreachable("the parser raised an unclassified failure");
  }
  return parsed.error;
};

/** Record both reporting channels, silenced, for one test. */
const recordReports = () => ({
  logged: spyOn(logger, "error").mockImplementation(() => undefined),
  captured: spyOn(captureModule, "captureObservedError").mockImplementation(
    () => undefined,
  ),
});

const readInvalidRowAst = () => {
  const read = createDecisionRowAstCache({ maxBytes: 4096 });
  return async () =>
    await read({
      key: decisionId,
      documentId: decisionId,
      read: async () => invalidStoredAst,
    });
};

const expectStoredValidationLog = (
  logged: ReturnType<typeof recordReports>["logged"],
): void => {
  expect(logged).toHaveBeenCalledTimes(1);
  expect(logged).toHaveBeenCalledWith(
    "case_law.decision.stored_payload_invalid",
    expect.objectContaining({
      decisionId,
      "error.code": "stored_corpus_invalid",
      "error.type": "StoredCorpusValidationError",
      "failure.sink": "case_law.decision.stored_payload_invalid",
    }),
  );
};

const expectStoredValidationReports = ({
  logged,
  captured,
}: ReturnType<typeof recordReports>): void => {
  expectStoredValidationLog(logged);
  expect(captured).toHaveBeenCalledTimes(1);
  const error = captured.mock.calls[0]?.[0];
  expect(error).toBeInstanceOf(StoredCorpusValidationError);
  if (!StoredCorpusValidationError.is(error)) {
    expect.unreachable(
      "The reader must retain its classified validation failure",
    );
  }
  expect(error.code).toBe("stored_corpus_invalid");
  expect(error.paths).toEqual(["$"]);
  expect(JSON.stringify(logged.mock.calls)).not.toContain("Synthetic private");
  expect(JSON.stringify(captured.mock.calls)).not.toContain(
    "Synthetic private",
  );
};

afterEach(() => {
  mock.restore();
});

describe("invalid stored decision payloads", () => {
  test("classifies an invalid document root without retaining decision content", () => {
    const error = validationFailureOf(invalidStoredAst);
    expect(error.code).toBe("stored_corpus_invalid");
    expect(error.paths).toEqual(["$"]);
    expect(JSON.stringify(error)).not.toContain("Synthetic private");
  });

  test("records nested issue paths from the payload root instead of rejected values", () => {
    const error = validationFailureOf(missingBlockFields);
    expect(error.paths).toEqual(
      expect.arrayContaining([
        "blocks.0",
        "blocks.0.id",
        "blocks.0.anchorId",
        "blocks.0.inlines",
      ]),
    );
    // A nested issue never appears under a path relative to its union.
    expect(error.paths).not.toContain("id");
    expect(error.paths).not.toContain("anchorId");
  });

  test("reports a row parse once with the paths the error carries", () => {
    const { logged, captured } = recordReports();
    const error = validationFailureOf(missingBlockFields, decisionId);
    expectStoredValidationLog(logged);
    expect(captured).toHaveBeenCalledTimes(1);
    expect(captured.mock.calls[0]?.[0]).toBe(error);
  });

  test("an unidentified parse leaves reporting to its reader", () => {
    const { logged, captured } = recordReports();
    validationFailureOf(missingBlockFields);
    expect(logged).not.toHaveBeenCalled();
    expect(captured).not.toHaveBeenCalled();
  });

  test("propagated validation reports once while distinct failures remain observable", async () => {
    const reports = recordReports();
    const first = validationFailureOf(invalidStoredAst, decisionId);
    for (let boundary = 0; boundary < 2; boundary += 1) {
      const recovered = await readCorpusForRecovery({
        documentId: decisionId,
        read: async () => {
          throw first;
        },
      });
      expect(recovered.isErr()).toBe(true);
    }
    expectStoredValidationReports(reports);
    const second = validationFailureOf(invalidStoredAst, decisionId);
    expect(second).not.toBe(first);
    expect(reports.logged).toHaveBeenCalledTimes(2);
    expect(reports.captured).toHaveBeenCalledTimes(2);
    expect(reports.captured.mock.calls.map(([error]) => error)).toEqual([
      first,
      second,
    ]);
    const otherDecisionId = createSafeId<"caseLawDecision">();
    const other = await readCorpusForRecovery({
      documentId: otherDecisionId,
      read: async () => {
        throw first;
      },
    });
    expect(other.isErr()).toBe(true);
    expect(reports.logged).toHaveBeenCalledTimes(3);
    expect(reports.captured).toHaveBeenCalledTimes(3);
    expect(reports.logged.mock.calls.at(-1)).toEqual([
      "case_law.decision.stored_payload_invalid",
      expect.objectContaining({ decisionId: otherDecisionId }),
    ]);
  });

  test("an invalid stored object served from the row copy is reported once", async () => {
    const { logged, captured } = recordReports();
    const served = await readCorpusPayloadOrFallback({
      documentId: decisionId,
      key: "synthetic-ast-key",
      step: "test.storedValidation",
      read: async () => parsePersistedCorpusAst(invalidStoredAst),
      fallback: () =>
        parsePersistedCorpusAst({ version: 1, blocks: [] }, decisionId),
    });
    expect(served).toMatchObject({ version: 1, blocks: [] });
    expectStoredValidationLog(logged);
    expect(captured).toHaveBeenCalledTimes(1);
    expect(captured.mock.calls[0]?.[0]).toBeInstanceOf(
      StoredCorpusValidationError,
    );
  });

  // Summary and citation passages share the analysis reader; web, MCP blocks,
  // and MCP outlines share the served reader through readDecisionHandler.
  test.each([
    {
      surface: "summary and citation passages through a cached row",
      read: async () =>
        await readDecisionAnalysisAst(
          {
            id: decisionId,
            versionTimestamp: "2026-01-01T00:00:00.000001Z",
            astS3Key: null,
            contentHash: null,
            documentAst: null,
            redactedAt: null,
            textWithdrawnAt: null,
          },
          {
            storageMode: "off",
            readTombstones: async () => new Set<string>(),
            readPgAst: readInvalidRowAst(),
          },
        ),
    },
    {
      surface: "summary and citation passages",
      read: async () =>
        await readDecisionAnalysisAst(
          {
            id: decisionId,
            versionTimestamp: "2026-01-01T00:00:00.000001Z",
            astS3Key: null,
            contentHash: null,
            documentAst: invalidStoredAst,
            redactedAt: null,
            textWithdrawnAt: null,
          },
          {
            storageMode: "off",
            readTombstones: async () => new Set<string>(),
          },
        ),
    },
  ])(
    "recovers the $surface validation failure as null and reports it once",
    async ({ read }) => {
      const reports = recordReports();
      expect(await read()).toBeNull();
      expectStoredValidationReports(reports);
    },
  );

  test.each([
    {
      surface: "web and MCP through a cached row",
      read: async () =>
        await readServedDecisionAst({
          availability: { redactedAt: null, textWithdrawnAt: null },
          astS3Key: null,
          contentHash: null,
          pgAst: null,
          readPgAst: readInvalidRowAst(),
          decisionId,
          corpusReadEnabled: false,
          readStore: async () => null,
        }),
    },
    {
      surface: "canonical object storage",
      read: async () =>
        await readCorpusPayloadOrFallback({
          documentId: decisionId,
          key: "synthetic-ast-key",
          step: "test.storedValidation",
          read: async () => parsePersistedCorpusAst(invalidStoredAst),
          fallback: () => null,
        }),
    },
    {
      surface: "web and MCP blocks and outline",
      read: async () =>
        await readServedDecisionAst({
          availability: { redactedAt: null, textWithdrawnAt: null },
          astS3Key: null,
          contentHash: null,
          pgAst: invalidStoredAst,
          decisionId,
          corpusReadEnabled: false,
          readStore: async () => null,
        }),
    },
  ])(
    "contains the $surface reader failure and reports it once",
    async ({ read }) => {
      const reports = recordReports();
      const outcome = await containPayloadUnavailable(async () => {
        await read();
        return "read";
      }, decisionId);
      expect(outcome).toEqual({ payload: null, unavailable: true });
      expectStoredValidationReports(reports);
    },
  );
});
