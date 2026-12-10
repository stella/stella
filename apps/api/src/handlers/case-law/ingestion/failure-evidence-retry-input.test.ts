import { panic, TaggedError } from "better-result";
import { expect, test } from "bun:test";

import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  type SourceAdapter,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";
import { RTF_RESIDUE_RULE_ID } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { readStoredDocumentObject } from "@stll/case-law-ingestion-core/stored-document-replay";
import { sha256Hex } from "@stll/sha256/bun";

import { withTestFetchInterceptor } from "@/api/tests/helpers/test-fetch";

import { courtListenerImport } from "./adapters/courtlistener/import";
import { courtListenerRecord } from "./adapters/courtlistener/test-records";
import {
  decodeFailureEvidenceRetryInput,
  rederiveFailureEvidenceFromStoredRaw,
} from "./failure-evidence-retry-input";
import { encodeIngestionFailureEvidence } from "./pipeline/failure-evidence";

const CAPTURE_SOURCE_KEY = "cz-ns";
const SOURCE_DOCUMENT_ID = "retained-document";
const SOURCE_TEXT = "<p>The court dismissed the application.</p>";
const BINARY_MEDIA_TYPE = "application/pdf";
const BINARY_PART = "document";
const LIMITS = { maxEncodedBytes: 64 * 1024, maxDecodedBytes: 32 * 1024 };

const normalInput = {
  caseNumber: "777 Co 800/2026",
  sourceDocumentId: SOURCE_DOCUMENT_ID,
  language: "cs",
  court: "Krajský soud",
  metadata: {},
  fulltext: "Rejected rendered text",
  sourceRaw: SOURCE_TEXT,
  sourceRawContentType: "text/html",
};

const captured = (decision: unknown) => ({
  ...encodeIngestionFailureEvidence({ type: "decision", decision }),
  sourceKey: CAPTURE_SOURCE_KEY,
  sourceDocumentId: SOURCE_DOCUMENT_ID,
});

const admittedInput = (
  evidence: Parameters<typeof decodeFailureEvidenceRetryInput>[0],
) => {
  const decoded = decodeFailureEvidenceRetryInput(evidence, LIMITS);
  return decoded.type === "ready"
    ? decoded
    : panic(`Expected retained input: ${decoded.reason}`);
};

const testRegistration = (
  reparseStoredRaw?: SourceAdapter["reparseStoredRaw"],
) => ({
  key: CAPTURE_SOURCE_KEY,
  source: reparseStoredRaw === undefined ? {} : { reparseStoredRaw },
});

test("verifies the payload digest, UTF-8 envelope budget, and capture version", () => {
  const evidence = captured(normalInput);
  expect(
    decodeFailureEvidenceRetryInput(
      {
        ...evidence,
        payload: `${evidence.payload} `,
      },
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "digest-mismatch" });

  const wide = captured({ ...normalInput, fulltext: "法院".repeat(200) });
  expect(
    decodeFailureEvidenceRetryInput(wide, {
      ...LIMITS,
      maxEncodedBytes: wide.payload.length,
    }),
  ).toEqual({ type: "held", reason: "input-too-large" });

  const future = JSON.stringify({ version: 42, record: {} });
  expect(
    decodeFailureEvidenceRetryInput(
      {
        ...evidence,
        payload: future,
        payloadHash: sha256Hex(future),
      },
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "unsupported-input" });

  const invalid = "{";
  expect(
    decodeFailureEvidenceRetryInput(
      {
        ...evidence,
        payload: invalid,
        payloadHash: sha256Hex(invalid),
      },
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "malformed-input" });
});

test("rejects malformed or oversized base64 and prefers captured binary bytes", () => {
  const evidence = captured({
    ...normalInput,
    sourceRawBytes: "AAEC",
    sourceRawContentType: BINARY_MEDIA_TYPE,
  });
  const decoded = admittedInput(evidence);
  expect([...decoded.input.raw]).toEqual([0, 1, 2]);
  expect(decoded.input.contentType).toBe(BINARY_MEDIA_TYPE);
  expect(decoded.retained.sourceRaw).toBeUndefined();

  expect(
    decodeFailureEvidenceRetryInput(evidence, {
      ...LIMITS,
      maxDecodedBytes: 2,
    }),
  ).toEqual({ type: "held", reason: "input-too-large" });

  expect(
    decodeFailureEvidenceRetryInput(
      captured({
        ...normalInput,
        sourceRawBytes: "AR==",
        sourceRawContentType: BINARY_MEDIA_TYPE,
      }),
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "malformed-input" });
});

test("holds tombstones, missing raw, and captures that do not name the evidence row", () => {
  const evidence = captured(normalInput);
  expect(
    decodeFailureEvidenceRetryInput(
      {
        ...evidence,
        ...encodeIngestionFailureEvidence({
          type: "withdrawn",
          sourceDocumentId: SOURCE_DOCUMENT_ID,
        }),
      },
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "withdrawn" });
  expect(
    decodeFailureEvidenceRetryInput(
      captured({
        ...normalInput,
        sourceRaw: undefined,
      }),
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "missing-input" });
  expect(
    decodeFailureEvidenceRetryInput(
      {
        ...evidence,
        sourceDocumentId: "unrelated-document",
      },
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "identity-mismatch" });
});

const sidecarBytes = Uint8Array.of(0, 1, 2);

test("only captured sidecars can satisfy a reference and the writer gets the original capture", async () => {
  const sourceRaw = encodeSourceRawEnvelope({ listing: "{}" });
  const capture = {
    ...normalInput,
    sourceRaw,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    sourceRawObjects: {
      [BINARY_PART]: {
        bytes: Buffer.from(sidecarBytes).toString("base64"),
        contentType: BINARY_MEDIA_TYPE,
      },
    },
  };
  const decoded = admittedInput(captured(capture));
  const result = await rederiveFailureEvidenceFromStoredRaw({
    decoded,
    registration: testRegistration(async (stored: StoredRawReparseInput) => {
      const file = await readStoredDocumentObject(stored, BINARY_PART);
      expect([...(file.unwrap() ?? [])]).toEqual([...sidecarBytes]);
      const unrelated = await stored.readObject?.("unrelated-object");
      expect(unrelated?.unwrap()).toBeNull();

      // The fixture uses the same canonical output type as a real adapter.
      const mapped = courtListenerImport
        .mapRecord(courtListenerRecord())
        .unwrap();
      return {
        type: "parsed",
        result: {
          ...mapped,
          sourceDocumentId: SOURCE_DOCUMENT_ID,
          sourceRaw: new TextDecoder().decode(stored.raw),
        },
      };
    }),
  });
  if (result.type !== "ready" || result.item.type !== "decision") {
    panic("Expected a re-derived decision");
  }
  expect(result.item.decision.sourceRaw).toBe(sourceRaw);
  expect([
    ...(result.item.decision.sourceRawObjects?.[BINARY_PART]?.bytes ?? []),
  ]).toEqual([...sidecarBytes]);
  expect(result.item.decision.fulltext).not.toBe(normalInput.fulltext);

  const rawWithRef = encodeSourceRawEnvelope(
    { listing: "{}" },
    {
      [BINARY_PART]: {
        contentType: BINARY_MEDIA_TYPE,
        location: "old-reference",
        byteLength: sidecarBytes.byteLength,
        sha256: sha256Hex(sidecarBytes),
      },
    },
  );
  expect(
    decodeFailureEvidenceRetryInput(
      captured({
        ...capture,
        sourceRaw: rawWithRef,
        sourceRawObjects: undefined,
      }),
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "missing-input" });
  expect(
    decodeFailureEvidenceRetryInput(
      captured({
        ...capture,
        sourceRaw: rawWithRef,
        sourceRawObjects: {
          [BINARY_PART]: { bytes: "AAED", contentType: BINARY_MEDIA_TYPE },
        },
      }),
      LIMITS,
    ),
  ).toEqual({ type: "held", reason: "digest-mismatch" });
});

test("the import-only parser re-derives a full CourtListener record without a publisher", async () => {
  await withTestFetchInterceptor(
    () => panic("Retained-input replay contacted the publisher"),
    async () => {
      const record = courtListenerRecord();
      const direct = JSON.stringify(record);
      const registration = {
        key: courtListenerImport.key,
        source: courtListenerImport,
      };
      for (const payload of [
        { payload: direct, payloadHash: sha256Hex(direct) },
        encodeIngestionFailureEvidence(record),
      ]) {
        const decoded = admittedInput({
          ...payload,
          sourceKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
          sourceDocumentId: null,
        });
        // The record never mapped, so its row is dated by date_filed.
        expect(decoded.input.decisionDate).toBe(record.cluster.date_filed);
        const result = await rederiveFailureEvidenceFromStoredRaw({
          decoded,
          registration,
        });
        expect(result).toMatchObject({
          type: "ready",
          item: {
            type: "decision",
            decision: { sourceDocumentId: record.cluster.id },
          },
        });
      }
    },
  );
});

test("replay binds the capture to its registered source and parsed document identity", async () => {
  const decoded = admittedInput(captured(normalInput));
  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: {
        key: IMPORT_SOURCE_KEYS.COURTLISTENER,
        source: courtListenerImport,
      },
    }),
  ).toEqual({ type: "held", reason: "identity-mismatch" });

  const unrelated = courtListenerImport
    .mapRecord(courtListenerRecord())
    .unwrap();
  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: testRegistration(() => ({
        type: "parsed",
        result: unrelated,
      })),
    }),
  ).toEqual({
    type: "refused",
    reason: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
  });
});

class SyntheticParserError extends TaggedError("SyntheticParserError")<{
  message: string;
}> {}

test("refusal, missing capability, and unexpected errors are distinct", async () => {
  const decoded = admittedInput(captured(normalInput));
  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: testRegistration(),
    }),
  ).toEqual({ type: "held", reason: "unsupported-input" });
  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: testRegistration(() => ({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
        detail: "detail must not cross this boundary",
      })),
    }),
  ).toEqual({
    type: "refused",
    reason: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
  });

  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: testRegistration(() => ({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
        detail: "detail must not cross this boundary",
        refusedTextRule: RTF_RESIDUE_RULE_ID,
      })),
    }),
  ).toEqual({
    type: "refused",
    refusedTextRule: RTF_RESIDUE_RULE_ID,
    reason: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
  });
  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: testRegistration(() => {
        throw new PlainTextError({
          message: "reason only",
          reason: "rtf-syntax",
        });
      }),
    }),
  ).toEqual({
    type: "refused",
    refusedTextRule: RTF_RESIDUE_RULE_ID,
    reason: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
  });

  const error = new SyntheticParserError({
    message: "Synthetic parser failure",
  });
  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: testRegistration(() => {
        throw error;
      }),
    }),
  ).toEqual({ type: "failed", error });

  const controller = new AbortController();
  controller.abort();
  expect(
    await rederiveFailureEvidenceFromStoredRaw({
      decoded,
      registration: testRegistration(() =>
        panic("Cancelled parser must not start"),
      ),
      signal: controller.signal,
    }),
  ).toEqual({ type: "failed", error: controller.signal.reason });
});
