import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";

import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import { caseLawPayloadOwnerFromSelection } from "@/api/lib/case-law/payload-read-admission";
import {
  isRawCopyTargetMismatch,
  openRawSourceWriteWindow,
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
  sourceBinaryRef,
} from "@/api/lib/legal-search/raw-source-storage";
import {
  captureSkDocumentRaw,
  SK_DOCUMENT_RAW_PART,
  SkDocumentRawMissingError,
  skDocumentRawStorage,
} from "@/api/lib/legal-search/sk-document-raw";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { memorySkDocumentRawStorage } from "@/api/tests/helpers/sk-document-raw-storage";

const bytes = new TextEncoder().encode("%PDF-1.7 not a pdf");

describe("deferred document raw capture", () => {
  test("retains every complete body independently of PDF parsing and preserves the envelope", async () => {
    const memory = memorySkDocumentRawStorage();
    const parts = { listing: '{"id":1}', detail: '{"id":2}' };
    const raw = encodeSourceRawEnvelope(parts);
    const options = {
      sourceId: createSafeId<"caseLawSource">(),
      decisionId: createSafeId<"caseLawDecision">(),
      window: openRawSourceWriteWindow(),
      storedKey: null,
      storedContentType: null,
      inlineRaw: raw,
      bytes,
      signal: new AbortController().signal,
      storage: memory.storage,
      beforeRemoteEffect: async <T>(effect: () => Promise<T>) => await effect(),
    };
    const captured = await captureSkDocumentRaw(options);
    expect(Result.isOk(captured)).toBe(true);
    if (Result.isError(captured)) {
      return;
    }
    const written = captured.value;
    const envelope = new TextDecoder().decode(
      memory.objects.get(written.sourceRawS3Key),
    );
    expect(decodeSourceRawEnvelope(envelope)).toEqual(parts);
    const ref =
      decodeSourceRawEnvelopeObjects(envelope)[SK_DOCUMENT_RAW_PART] ??
      panic("document reference missing");
    expect(memory.objects.get(ref.location)).toEqual(bytes);
    expect(ref.contentType).toBe("application/pdf");
    expect(ref.byteLength).toBe(bytes.byteLength);
    expect(written.sourceRawContentType).toBe(SOURCE_RAW_ENVELOPE_CONTENT_TYPE);
    const replayed = await captureSkDocumentRaw({
      ...options,
      window: openRawSourceWriteWindow(),
      storedKey: {
        key: written.sourceRawS3Key,
        owner: caseLawPayloadOwnerFromSelection({
          decisionId: options.decisionId,
          generation: written.sourceRawS3Key,
        }),
      },
      storedContentType: written.sourceRawContentType,
    });
    expect(replayed).toEqual(Result.ok(written));
    expect(memory.objects.size).toBe(2);
  });

  test("keeps an older wrapper verbatim beside the fetched object", async () => {
    const memory = memorySkDocumentRawStorage();
    const raw = '{ "listItem": {"id": 1}, "detail": null }';
    const capture = await captureSkDocumentRaw({
      sourceId: createSafeId<"caseLawSource">(),
      decisionId: createSafeId<"caseLawDecision">(),
      window: openRawSourceWriteWindow(),
      storedKey: null,
      storedContentType: "application/json",
      inlineRaw: raw,
      bytes,
      signal: new AbortController().signal,
      storage: memory.storage,
      beforeRemoteEffect: async <T>(effect: () => Promise<T>) => await effect(),
    });
    expect(Result.isOk(capture)).toBe(true);
    if (Result.isError(capture)) {
      return;
    }
    const written = capture.value;
    expect(
      decodeSourceRawEnvelope(
        new TextDecoder().decode(memory.objects.get(written.sourceRawS3Key)),
      ),
    ).toEqual({ legacy: raw });
  });

  test("a missing stored envelope refuses capture instead of replacing the prior observation", async () => {
    const memory = memorySkDocumentRawStorage();
    const decisionId = createSafeId<"caseLawDecision">();
    const missingKey = "missing-envelope";
    const result = await captureSkDocumentRaw({
      sourceId: createSafeId<"caseLawSource">(),
      decisionId,
      window: openRawSourceWriteWindow(),
      storedKey: {
        key: missingKey,
        owner: caseLawPayloadOwnerFromSelection({
          decisionId,
          generation: missingKey,
        }),
      },
      storedContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      inlineRaw: null,
      bytes,
      signal: new AbortController().signal,
      storage: memory.storage,
      beforeRemoteEffect: async <T>(effect: () => Promise<T>) => await effect(),
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }
    expect(result.error).toBeInstanceOf(SkDocumentRawMissingError);
    expect(memory.objects.size).toBe(0);
  });

  test.each(["binary", "envelope"] as const)(
    "refuses capture when an existing target %s holds other bytes",
    async (kind) => {
      const fake = startFakeS3();
      try {
        const sourceId = createSafeId<"caseLawSource">();
        const decisionId = createSafeId<"caseLawDecision">();
        const owner = {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId,
          documentId: decisionId,
        } as const;
        const parts = { listing: '{"id":9}' };
        const raw = encodeSourceRawEnvelope(parts);
        const binaryRef = sourceBinaryRef({
          ...owner,
          bytes,
          contentType: "application/pdf",
        });
        const expectedEnvelope = encodeSourceRawEnvelope(parts, {
          [SK_DOCUMENT_RAW_PART]: binaryRef,
        });
        const envelopeKey = rawSourcePayloadKey({
          owner,
          data: expectedEnvelope,
        });
        const targetKey = kind === "binary" ? binaryRef.location : envelopeKey;
        fake.put(envBase.S3_BUCKET, targetKey, "other-bytes", "text/plain");

        const captured = await captureSkDocumentRaw({
          sourceId,
          decisionId,
          window: openRawSourceWriteWindow(),
          storedKey: null,
          storedContentType: null,
          inlineRaw: raw,
          bytes,
          signal: new AbortController().signal,
          storage: skDocumentRawStorage,
          beforeRemoteEffect: async <T>(effect: () => Promise<T>) =>
            await effect(),
        });

        expect(Result.isError(captured)).toBe(true);
        if (Result.isError(captured)) {
          expect(isRawCopyTargetMismatch(captured.error)).toBe(true);
          expect(captured.error.message).toContain(targetKey);
        }
      } finally {
        fake.stop();
      }
    },
  );
});
