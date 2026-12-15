import { UnhandledException } from "better-result";
import { describe, expect, test } from "bun:test";
import { randomFillSync } from "node:crypto";
import * as v from "valibot";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { persistedDocumentAstSchema } from "@stll/legal-ast/document-ast";
import { EMPTY_AST } from "@stll/legal-ast/document-types";
import { rejectionOf } from "@stll/property-testing/rejection";

import { CASE_LAW_CORPUS_MIRROR_STATUS } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  PayloadBudgetError,
  zstdCompress,
  zstdCompressBound,
} from "@/api/lib/compression";
import { CORPUS_STORAGE_MODES } from "@/api/lib/corpus-storage-mode";
import {
  CorpusMemberDigestMismatchError,
  CorpusMemberTombstonedError,
  CorpusPayloadUnavailableError,
  STORED_CORPUS_VALIDATION_CODE,
  StoredCorpusValidationError,
  TimeoutError,
} from "@/api/lib/errors/tagged-errors";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import type { PackedCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { corpusMemberDigest } from "@/api/lib/legal-search/corpus-pack";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  classifyCorpusReadFailure,
  CORPUS_TRANSFER_MAX_BYTES,
  corpusContentHash,
  corpusKeys,
  corpusMirrorColumns,
  corpusPayloadDisposition,
  corpusReadFailureIsPermanent,
  deleteCorpusDocument,
  EMPTY_CORPUS_CONTENT_HASHES,
  parsePersistedCorpusAst,
  parsePersistedCorpusSections,
  planCorpusDocumentWrite,
  readCorpusAtAuthoritativePointer,
  readCorpusBytesAt,
  readCorpusPayloadOrFallback,
  readCorpusText,
  storedCorpusWrite,
  TRIMMED_CORPUS_PAYLOAD_COLUMNS,
  writeCorpusDocument,
} from "@/api/lib/legal-search/corpus-storage";
import type {
  CorpusPayload,
  WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";
import type { CorpusTombstoneEntry } from "@/api/lib/legal-search/corpus-tombstones";
import { LIMITS } from "@/api/lib/limits";
import { MissingCorpusObjectError } from "@/api/lib/s3";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

/** Nothing erased: the denial list a read consults when the case is not it. */
const noTombstones = async (): Promise<ReadonlySet<string>> =>
  await Promise.resolve(new Set<string>());

describe("corpus mirror state columns", () => {
  test("partition pending and settled pointer states", () => {
    expect(
      corpusMirrorColumns({
        status: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
      }),
    ).toEqual({
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
      contentHash: null,
    });
    expect(
      corpusMirrorColumns({
        status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        written: {
          textKey: "corpus/text.zst",
          sectionsKey: "corpus/sections.zst",
          astKey: "corpus/ast.zst",
          contentHash: "content-hash",
        },
        fulltextBytes: fulltextBytesOf("Rozsudek č. 1"),
      }),
    ).toEqual({
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      textS3Key: "corpus/text.zst",
      normalizedS3Key: "corpus/sections.zst",
      astS3Key: "corpus/ast.zst",
      contentHash: "content-hash",
      // "č" is two bytes in UTF-8: the size Postgres's octet_length reports.
      fulltextBytes: 14,
    });
  });
});

/**
 * Canonical storage serves reads from object storage, so a write path that
 * keeps persisting the Postgres payload columns leaves rows in a shape the
 * deployed mode does not describe and makes any external cleanup pass chase
 * the writers. The disposition is the single place that answers whether a
 * settling write may drop them, so it is asserted over the whole mode set
 * rather than over the modes that happen to be interesting.
 */
describe("corpusPayloadDisposition", () => {
  const written = {
    textKey: "corpus/text.zst",
    sectionsKey: "corpus/sections.zst",
    astKey: "corpus/ast.zst",
    contentHash: "content-hash",
  } as const satisfies WriteCorpusResult;

  test("only canonical storage drops the columns, and only once written", () => {
    const dispositions = Object.fromEntries(
      CORPUS_STORAGE_MODES.map((mode) => [
        mode,
        {
          confirmed: corpusPayloadDisposition({ mode, written }),
          unwritten: corpusPayloadDisposition({ mode, written: null }),
        },
      ]),
    );

    expect(dispositions).toEqual({
      off: { confirmed: "retain", unwritten: "retain" },
      "dual-write": { confirmed: "retain", unwritten: "retain" },
      canonical: { confirmed: "trim", unwritten: "retain" },
    });
  });

  test("every storage mode is decided", () => {
    // A new mode must not inherit "retain" by omission: the switch is
    // exhaustive, and this pins the set the assertion above covers.
    expect(new Set(CORPUS_STORAGE_MODES)).toEqual(
      new Set(["off", "dual-write", "canonical"]),
    );
  });

  test("the trimmed shape nulls exactly the three payload columns", () => {
    expect(TRIMMED_CORPUS_PAYLOAD_COLUMNS).toEqual({
      fulltext: null,
      sections: null,
      documentAst: null,
    });
  });
});

describe("readCorpusText bounded corpus read", () => {
  test("rejects with a TimeoutError when the underlying S3 op never settles", async () => {
    let captured: unknown;
    try {
      // A stalled socket: the read promise never resolves or rejects.
      const neverSettles = new Promise<Uint8Array>(() => {
        // Intentionally never calls resolve/reject.
      });
      await readCorpusText("legal-corpus/never/text.zst", {
        readObject: async () => await neverSettles,
        readTombstones: noTombstones,
        timeoutMs: 25, // timeout under test
      });
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(TimeoutError);
    expect(captured).toMatchObject({ label: "corpus-read-text" });
  });

  test("returns the decompressed text when the read settles in time", async () => {
    const seen: { key: string; maxBytes: number }[] = [];
    const text = await readCorpusText("legal-corpus/ok/text.zst", {
      readObject: async ({ key, maxBytes }) => {
        seen.push({ key, maxBytes });
        return await Promise.resolve(zstdCompress("hello corpus"));
      },
      readTombstones: noTombstones,
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
    });

    expect(text).toBe("hello corpus");
    expect(seen).toEqual([
      { key: "legal-corpus/ok/text.zst", maxBytes: CORPUS_TRANSFER_MAX_BYTES },
    ]);
  });

  test("a corrupt text frame without a Postgres copy is a lasting read failure", async () => {
    const key = "legal-corpus/corrupt/text.zst";
    const rejection: unknown = await rejectionOf(
      readCorpusPayloadOrFallback({
        documentId: "d1",
        key,
        step: "read-text",
        read: async () =>
          await readCorpusText(key, {
            readObject: async () =>
              await Promise.resolve(
                new TextEncoder().encode("not a zstd frame"),
              ),
            readTombstones: noTombstones,
          }),
        fallback: () => null,
      }),
    );

    expect(rejection).toBeInstanceOf(CorpusPayloadUnavailableError);
    expect(classifyCorpusReadFailure(rejection)).toMatchObject({
      kind: "invalid",
      raised: rejection,
      error: expect.any(StoredCorpusValidationError),
    });
    expect(corpusReadFailureIsPermanent(rejection)).toBe(true);
  });

  test("the transfer ceiling admits a frame at zstd's bound over the decompressed ceiling", () => {
    // Incompressible input yields a frame larger than the input; the
    // transfer ceiling must therefore sit above the decompressed one by at
    // least that overhead, or a valid payload at the decompressed ceiling
    // could be refused before decoding.
    const random = new Uint8Array(4096);
    randomFillSync(random);
    const frame = zstdCompress(random);
    expect(frame.byteLength).toBeGreaterThan(random.byteLength);
    expect(frame.byteLength).toBeLessThanOrEqual(
      zstdCompressBound(random.byteLength),
    );
    expect(CORPUS_TRANSFER_MAX_BYTES).toBe(
      zstdCompressBound(LIMITS.corpusPayloadMaxDecompressedBytes),
    );
    expect(CORPUS_TRANSFER_MAX_BYTES).toBeGreaterThan(
      LIMITS.corpusPayloadMaxDecompressedBytes,
    );
  });
});

describe("authoritative corpus pointer reread", () => {
  const missing = (key: string) =>
    new MissingCorpusObjectError({
      message: `Corpus object is absent: ${key}`,
      key,
    });

  test("retries one changed pointer after a confirmed absence", async () => {
    const oldKey = formatCorpusLocation({
      type: "packed",
      packKey: "legal-corpus/packs/jurisdiction=SVK/old.stlpack",
      offset: 10,
      length: 20,
      sha256: "a".repeat(64),
    });
    const replacementKey = formatCorpusLocation({
      type: "packed",
      packKey: "legal-corpus/packs/jurisdiction=SVK/new.stlpack",
      offset: 30,
      length: 20,
      sha256: "b".repeat(64),
    });
    const reads: string[] = [];
    const value = await readCorpusAtAuthoritativePointer({
      storedKey: oldKey,
      read: async (key) => {
        reads.push(key);
        if (key === oldKey) {
          throw missing(key);
        }
        return "payload";
      },
      rereadStoredKey: async () => await Promise.resolve(replacementKey),
    });

    expect(value).toBe("payload");
    expect(reads).toEqual([oldKey, replacementKey]);
  });

  test("preserves the first absence when authority is unchanged", async () => {
    const first = missing("legal-corpus/current.zst");
    let rereads = 0;
    const rejection: unknown = await rejectionOf(
      readCorpusAtAuthoritativePointer({
        storedKey: first.key,
        read: async () => await Promise.reject(first),
        rereadStoredKey: async () => {
          rereads += 1;
          return first.key;
        },
      }),
    );

    expect(rejection).toBe(first);
    expect(rereads).toBe(1);
  });

  test("does not reread authority for another storage failure", async () => {
    const failure = new Error("authorization failed");
    let rereads = 0;
    const rejection: unknown = await rejectionOf(
      readCorpusAtAuthoritativePointer({
        storedKey: "legal-corpus/current.zst",
        read: async () => await Promise.reject(failure),
        rereadStoredKey: async () => {
          rereads += 1;
          return "legal-corpus/replacement.zst";
        },
      }),
    );

    expect(rejection).toBe(failure);
    expect(rereads).toBe(0);
  });
});

describe("persisted corpus JSON validation", () => {
  test("preserves compatibility with additive section fields", () => {
    expect(
      parsePersistedCorpusSections([
        {
          index: 0,
          type: "header",
          title: null,
          text: "Rozsudok",
          upstreamAddition: true,
        },
      ]),
    ).toEqual([{ index: 0, type: "header", title: null, text: "Rozsudok" }]);
  });

  test("rejects malformed section and AST claims", () => {
    expect(() =>
      parsePersistedCorpusSections([
        { index: "0", type: "header", title: null, text: "Rozsudok" },
      ]),
    ).toThrow('Invalid type: Expected number but received "0"');
    expect(() =>
      parsePersistedCorpusAst({ version: 1, blocks: [{ type: "paragraph" }] }),
    ).toThrow(StoredCorpusValidationError);
    expect(() => parsePersistedCorpusAst([])).toThrow(
      StoredCorpusValidationError,
    );
    expect(() => parsePersistedCorpusAst({ unexpected: true })).toThrow(
      StoredCorpusValidationError,
    );
  });

  test("serves a stored AST whose block role this reader does not declare", () => {
    const parsed = parsePersistedCorpusAst({
      version: 1,
      blocks: [
        {
          id: "p1",
          anchorId: "p-1",
          type: "paragraph",
          role: "declared-by-a-newer-parser",
          inlines: [{ type: "text", text: "Rozsudok" }],
        },
      ],
    });
    const block = parsed?.blocks.at(0);
    expect(block?.type).toBe("paragraph");
    expect(block?.type === "paragraph" ? block.role : null).toBe("unknown");
  });

  test("serves a stored AST with a block kind this reader cannot render as an unread paragraph", () => {
    const parsed = parsePersistedCorpusAst({
      version: 1,
      blocks: [
        { id: "s1", anchorId: "s-1", type: "sidebar", body: "aside" },
        {
          id: "p1",
          anchorId: "p-1",
          type: "paragraph",
          inlines: [
            { type: "small-caps", children: [{ type: "text", text: "NS" }] },
          ],
        },
      ],
    });
    expect(parsed).not.toBeNull();
    // The block the reader has no shape for keeps its text and identity; the
    // paragraph beside it keeps every character the unknown inline carried.
    expect(
      parsed !== null && "blocks" in parsed
        ? parsed.blocks.map((block) => [
            block.id,
            block.type === "paragraph" ? (block.storedType ?? null) : null,
            block.plainText,
          ])
        : null,
    ).toEqual([
      ["s1", "sidebar", "aside"],
      ["p1", null, "NS"],
    ]);
  });

  test("a read of late head matter is one degraded record and captures no exception", () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    try {
      const paragraph = (id: string, role: string) => ({
        id,
        anchorId: id,
        type: "paragraph",
        role,
        inlines: [{ type: "text", text: id }],
      });
      parsePersistedCorpusAst(
        {
          version: 1,
          blocks: [
            paragraph("reasons", "argumentation"),
            paragraph("publisher", "apparatus"),
          ],
        },
        "decision-stored-before-order-rule",
      );
      expect(analytics.exceptions()).toEqual([]);
      expect(
        logs.records.filter(
          ({ message }) => message === "case_law.stored_ast_degraded",
        ),
      ).toMatchObject([
        {
          severityText: "WARN",
          attributes: {
            documentId: "decision-stored-before-order-rule",
            outcome: "degraded",
            "measure.astHeadMatterOrder": 1,
            "failure.grade": "anticipated",
            "failure.reason": "stored_ast_degraded",
          },
        },
      ]);
    } finally {
      logs.restore();
      analytics.restore();
    }
  });

  test("a read of undeclared vocabulary is a graded record, not a captured exception", () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    try {
      parsePersistedCorpusAst({
        version: 1,
        blocks: [{ id: "s1", anchorId: "s-1", type: "sidebar", body: "aside" }],
      });
      expect(analytics.exceptions()).toEqual([]);
      const [record, ...rest] = logs.records.filter(
        ({ message }) => message === "case_law.stored_ast_degraded",
      );
      expect(rest).toEqual([]);
      expect(record?.attributes).toMatchObject({
        outcome: "degraded",
        vocabulary: "block-type:sidebar",
        "measure.astBlockType": 1,
        "error.class": "StoredAstDegradedError",
      });
      // A frame of this build, so the shadow aggregate never reads it as
      // a degraded fingerprint.
      expect(record?.attributes?.["error.frame"]).toEqual(
        expect.stringContaining("stored-ast-outcome.ts:"),
      );
      expect(record?.attributes).not.toHaveProperty(
        "error.fingerprint_degraded",
      );
      // The stored text never leaves in the record.
      expect(JSON.stringify(record)).not.toContain("aside");
    } finally {
      logs.restore();
      analytics.restore();
    }
  });

  test("serves a row stored with head matter after the body, in stored order", () => {
    const paragraph = (id: string, role: string) => ({
      id,
      anchorId: id,
      type: "paragraph",
      role,
      inlines: [{ type: "text", text: id }],
    });
    const parsed = parsePersistedCorpusAst(
      {
        version: 1,
        blocks: [
          paragraph("caption", "apparatus"),
          paragraph("reasons", "argumentation"),
          paragraph("publisher", "apparatus"),
        ],
      },
      "decision-stored-before-order-rule",
    );
    expect(parsed?.blocks.map((block) => block.id)).toEqual([
      "caption",
      "reasons",
      "publisher",
    ]);
  });
});

/**
 * The read policy has to separate "object storage hiccuped, Postgres still
 * holds the payload" from "the object IS the payload". Only the first may
 * degrade; the second has to fail, or a corpus outage renders as a decision
 * with no body.
 */
describe("readCorpusPayloadOrFallback", () => {
  const unreadable = async (): Promise<string> =>
    await Promise.reject(new Error("bucket unreachable"));

  test("returns the object when the read succeeds", async () => {
    const payload = await readCorpusPayloadOrFallback({
      documentId: "d1",
      key: "corpus/text.zst",
      step: "test",
      read: async () => await Promise.resolve("from object storage"),
      fallback: () => "from postgres",
    });

    expect(payload).toBe("from object storage");
  });

  test("degrades to the Postgres copy when one exists", async () => {
    const payload = await readCorpusPayloadOrFallback({
      documentId: "d1",
      key: "corpus/text.zst",
      step: "test",
      read: unreadable,
      fallback: () => "from postgres",
    });

    expect(payload).toBe("from postgres");
  });

  test("throws when the row has no Postgres copy to degrade to", async () => {
    // bun-types declares `.rejects.toBeInstanceOf` as void, so awaiting it
    // trips type-aware lint; capture the rejection explicitly instead.
    const rejection: unknown = await Promise.allSettled([
      readCorpusPayloadOrFallback({
        documentId: "d1",
        key: "corpus/text.zst",
        step: "test",
        read: unreadable,
        fallback: () => null,
      }),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );

    expect(rejection).toBeInstanceOf(CorpusPayloadUnavailableError);
  });

  test("does not pay for the fallback query on the happy path", async () => {
    let fallbacks = 0;

    await readCorpusPayloadOrFallback({
      documentId: "d1",
      key: "corpus/text.zst",
      step: "test",
      read: async () => await Promise.resolve("from object storage"),
      fallback: async () => {
        fallbacks += 1;
        return await Promise.resolve("from postgres");
      },
    });

    expect(fallbacks).toBe(0);
  });

  test("a payload read as empty is not treated as missing", async () => {
    const payload = await readCorpusPayloadOrFallback({
      documentId: "d1",
      key: "corpus/sections.json.zst",
      step: "test",
      read: async () => await Promise.resolve(null),
      fallback: () => null,
    });

    expect(payload).toBeNull();
  });

  describe("a member the store does not serve", () => {
    const unserved = async (): Promise<string> =>
      await Promise.reject(
        new CorpusMemberTombstonedError({
          message: "Fixture member is not served",
          location: "pack:fixture:0:1",
          refusal: "erased",
        }),
      );
    const counted = () => {
      const calls = { fallbacks: 0 };
      return {
        calls,
        fallback: () => {
          calls.fallbacks += 1;
          return "fallback payload";
        },
      };
    };

    test("is an unavailable payload and does not call the fallback", async () => {
      const { calls, fallback } = counted();
      const rejection: unknown = await readCorpusPayloadOrFallback({
        documentId: "d1",
        key: "corpus/text.zst",
        step: "test",
        read: unserved,
        fallback,
      })
        .then((payload) => payload)
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(CorpusPayloadUnavailableError);
      expect(classifyCorpusReadFailure(rejection).kind).toBe("unserved");
      expect(calls.fallbacks).toBe(0);
    });

    test("is absent where the caller asks for absence", async () => {
      const { calls, fallback } = counted();
      const payload = await readCorpusPayloadOrFallback({
        documentId: "d1",
        key: "corpus/text.zst",
        step: "test",
        read: unserved,
        fallback,
        whenUnserved: "absent",
      });

      expect(payload).toBeNull();
      expect(calls.fallbacks).toBe(0);
    });
  });
});

describe("classifyCorpusReadFailure", () => {
  const refusal = new CorpusMemberTombstonedError({
    message: "Fixture member is not served",
    location: "pack:fixture:0:1",
    refusal: "erased",
  });
  const invalid = new StoredCorpusValidationError({
    message: "Fixture payload failed validation",
    code: STORED_CORPUS_VALIDATION_CODE,
    paths: ["$"],
  });
  const unavailable = (cause: unknown) =>
    new CorpusPayloadUnavailableError({
      message: "Fixture object unavailable",
      documentId: "d1",
      key: "corpus/text.zst",
      cause,
    });
  const wrapped = (cause: unknown) => new UnhandledException({ cause });
  const wrappedTimes = (cause: unknown, layers: number): unknown =>
    layers === 0 ? cause : wrappedTimes(wrapped(cause), layers - 1);

  test.each([
    { name: "a bare refusal", error: refusal, kind: "unserved" },
    { name: "a wrapped refusal", error: wrapped(refusal), kind: "unserved" },
    {
      name: "a refusal wrapped twice",
      error: wrappedTimes(refusal, 2),
      kind: "unserved",
    },
    {
      name: "a refusal wrapped three times",
      error: wrappedTimes(refusal, 3),
      kind: "unserved",
    },
    {
      name: "an unavailable payload caused by a refusal",
      error: wrapped(unavailable(wrapped(refusal))),
      kind: "unserved",
    },
    {
      name: "a refusal under two unavailable payloads and three wrappers",
      error: wrapped(unavailable(wrapped(unavailable(wrapped(refusal))))),
      kind: "unserved",
    },
    {
      name: "a refusal behind a plain error cause",
      error: wrapped(new Error("read failed", { cause: refusal })),
      kind: "unserved",
    },
    {
      name: "a wrapped validation failure",
      error: wrapped(invalid),
      kind: "invalid",
    },
    {
      name: "a validation failure wrapped three times",
      error: wrappedTimes(invalid, 3),
      kind: "invalid",
    },
    {
      name: "an unavailable payload caused by a validation failure",
      error: unavailable(wrapped(invalid)),
      kind: "invalid",
    },
    {
      name: "an unavailable payload from an outage",
      error: wrapped(unavailable(wrapped(new Error("bucket unreachable")))),
      kind: "unavailable",
    },
    {
      name: "an unavailable payload wrapped twice",
      error: wrappedTimes(unavailable(new Error("bucket unreachable")), 2),
      kind: "unavailable",
    },
    {
      name: "anything else",
      error: wrapped(new Error("defect")),
      kind: "other",
    },
  ])("classifies $name", ({ error, kind }) => {
    expect(classifyCorpusReadFailure(error).kind).toBe(kind);
  });

  test("follows seven wrappers to an unavailable payload or an invalid copy", () => {
    const outage = unavailable(new Error("bucket unreachable"));
    expect(classifyCorpusReadFailure(wrappedTimes(outage, 7))).toEqual({
      kind: "unavailable",
      raised: outage,
    });
    expect(classifyCorpusReadFailure(wrappedTimes(invalid, 7))).toEqual({
      kind: "invalid",
      raised: invalid,
      error: invalid,
    });
  });

  test("a cause chain beyond its bound is not served", () => {
    expect(
      classifyCorpusReadFailure(wrappedTimes(new Error("deep"), 40)).kind,
    ).toBe("unserved");
  });

  const gone = new MissingCorpusObjectError({
    message: "Fixture object is absent",
    key: "corpus/text.zst",
  });
  const statusUnread = new CorpusMemberTombstonedError({
    message: "Fixture member status could not be read",
    location: "pack:fixture:0:1",
    refusal: "status-unread",
  });
  test.each([
    {
      name: "an erased member",
      error: wrapped(refusal),
      permanent: true,
    },
    {
      name: "a member whose status could not be read",
      error: wrapped(unavailable(wrapped(statusUnread))),
      permanent: false,
    },
    {
      name: "a member past its byte ceiling",
      error: wrapped(
        unavailable(
          wrapped(new PayloadBudgetError({ message: "Fixture over ceiling" })),
        ),
      ),
      permanent: true,
    },
    {
      name: "a member whose bytes do not match its digest",
      error: wrapped(
        unavailable(
          wrapped(
            new CorpusMemberDigestMismatchError({
              message: "Fixture digest mismatch",
              location: "pack:fixture:0:1",
              digest: "0",
            }),
          ),
        ),
      ),
      permanent: true,
    },
    {
      name: "a copy that failed validation",
      error: unavailable(wrapped(invalid)),
      permanent: true,
    },
    {
      name: "an object the store no longer holds",
      error: wrapped(unavailable(wrapped(gone))),
      permanent: true,
    },
    {
      name: "an absent object wrapped seven times",
      error: wrappedTimes(gone, 7),
      permanent: true,
    },
    {
      name: "an outage",
      error: wrapped(unavailable(wrapped(new Error("bucket unreachable")))),
      permanent: false,
    },
    {
      name: "an unclassified read failure",
      error: wrapped(new Error("read failed")),
      permanent: false,
    },
    {
      name: "a failure behind a cause chain deeper than the walk",
      error: wrappedTimes(new Error("read failed"), 40),
      permanent: false,
    },
  ])("calls $name permanent: $permanent", ({ error, permanent }) => {
    expect(corpusReadFailureIsPermanent(error)).toBe(permanent);
  });

  test("a cyclic cause chain is not permanent", () => {
    const first = new Error("read failed");
    const second = new Error("read failed again", { cause: first });
    Object.assign(first, { cause: second });
    expect(classifyCorpusReadFailure(second).kind).toBe("unserved");
    expect(corpusReadFailureIsPermanent(second)).toBe(false);
  });

  test("a cyclic cause chain is not served", () => {
    const first = new Error("first");
    const second = new Error("second", { cause: first });
    Object.assign(first, { cause: second });
    expect(classifyCorpusReadFailure(wrapped(second)).kind).toBe("unserved");
  });

  test("keeps the unwrapped rejection for a caller to re-throw", () => {
    const outage = unavailable(new Error("bucket unreachable"));
    expect(classifyCorpusReadFailure(wrappedTimes(outage, 3)).raised).toBe(
      outage,
    );
    expect(classifyCorpusReadFailure(wrapped(refusal))).toEqual({
      kind: "unserved",
      raised: refusal,
    });
  });
});

describe("empty corpus payload hashes", () => {
  /**
   * These identify the objects a metadata-first ingest writes before the
   * document exists, and an operator counts and repairs rows by them
   * (`backfill-corpus-storage.ts --include-stale-empty`). Pinning the
   * values means a change to the hash function or to the empty shapes
   * shows up as a failing test rather than as a repair run that silently
   * matches nothing.
   */
  test("cover the empty shapes a metadata-first ingest writes", () => {
    // The two shapes the pipeline itself writes stay pinned by value; the
    // matrix additionally covers legacy column shapes the backfill copies
    // verbatim (stored `[]` sections, a valid AST with no blocks).
    expect(EMPTY_CORPUS_CONTENT_HASHES).toContain(
      "38c18e8567ab7eb43737fbcb0b460cc715edc003359f072526757949857ba315",
    );
    expect(EMPTY_CORPUS_CONTENT_HASHES).toContain(
      "c21295bcba9c492b8fa6894ee2fcd6ca93b825ea61fc4965d00f41ea611071e2",
    );
    expect(EMPTY_CORPUS_CONTENT_HASHES).toHaveLength(4);
    expect(new Set(EMPTY_CORPUS_CONTENT_HASHES).size).toBe(4);
    expect(EMPTY_CORPUS_CONTENT_HASHES).toContain(
      corpusContentHash({ text: "", sections: [], ast: null }),
    );
  });

  test("a payload carrying a document hashes to none of them", () => {
    const real = corpusContentHash({
      text: "Rozsudok",
      sections: null,
      ast: EMPTY_AST,
    });

    expect([...EMPTY_CORPUS_CONTENT_HASHES]).not.toContain(real);
  });

  test("an empty text and a null text are the same payload", () => {
    expect(
      corpusContentHash({ text: "", sections: null, ast: EMPTY_AST }),
    ).toBe(corpusContentHash({ text: null, sections: null, ast: EMPTY_AST }));
  });

  test("a stored document keeps the hash it was written with", () => {
    // Every corpus key and every content comparison in the corpus derives
    // from this value, so the hash of a known payload is part of the storage
    // format, not an implementation detail.
    expect(
      corpusContentHash({
        text: "Rozsudok",
        sections: [{ index: 0, type: "header", title: null, text: "Rozsudok" }],
        ast: EMPTY_AST,
      }),
    ).toBe("9d69e9cdfe9a15179939cc74ac6af324d03b6dc049bf4fe010971b56767bab2b");
  });
});

describe("planCorpusDocumentWrite", () => {
  const documentId = "0d2f4a5e-9c1b-4c62-8b1a-3f6f2f8f9e10";
  const jurisdiction = "SVK";
  const documentText =
    "Rozsudok v mene Slovenskej republiky. Súd rozhodol o veci samej.";
  const documentPayload: CorpusPayload = {
    text: documentText,
    sections: [
      {
        index: 0,
        type: "header",
        title: null,
        text: "Rozsudok v mene Slovenskej republiky.",
      },
    ],
    ast: EMPTY_AST,
  };
  /** The write the settle path would record for `documentPayload`. */
  const recordedWrite = (id: string, partition: string) => {
    const contentHash = corpusContentHash(documentPayload);
    return {
      ...corpusKeys({ documentId: id, jurisdiction: partition, contentHash }),
      contentHash,
    };
  };

  test("classifies payloads by document content independently of AST metadata", () => {
    const texts = [null, ""];
    const sectionShapes = [null, []];
    const emptyEnvelope = {
      version: 1,
      source: {
        system: "synthetic",
        documentId,
        webUrl: "",
        printUrl: "",
      },
      metadata: {
        caseNumber: "1 A 1/2026",
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [],
    } satisfies DocumentAst;
    // A decision-specific envelope is outside the constant empty hash set.
    expect(
      EMPTY_CORPUS_CONTENT_HASHES.includes(
        corpusContentHash({ text: null, sections: null, ast: emptyEnvelope }),
      ),
    ).toBe(false);
    const astShapes = [EMPTY_AST, null, emptyEnvelope];
    for (const text of texts) {
      for (const sections of sectionShapes) {
        for (const ast of astShapes) {
          const contentHash = corpusContentHash({ text, sections, ast });
          const recorded = {
            ...corpusKeys({ documentId, jurisdiction, contentHash }),
            contentHash,
          };
          for (const stored of [null, recorded]) {
            expect(
              planCorpusDocumentWrite({
                documentId,
                jurisdiction,
                text,
                sections,
                ast,
                stored,
              }),
            ).toEqual({ type: "skipped-empty", written: null, contentHash });
          }
        }
      }
    }
    const readablePayloads = [
      { text: "Publisher headnote.", sections: null, ast: emptyEnvelope },
      {
        text: null,
        sections: [
          {
            index: 0,
            type: "header",
            title: null,
            text: "Publisher headnote.",
          },
        ],
        ast: emptyEnvelope,
      },
      {
        text: null,
        sections: null,
        ast: {
          ...emptyEnvelope,
          blocks: [
            {
              id: "p1",
              anchorId: "p1",
              type: "paragraph",
              inlines: [{ type: "text", text: "Decision body." }],
              plainText: "Decision body.",
            },
          ],
        },
      },
    ] satisfies CorpusPayload[];
    for (const payload of readablePayloads) {
      expect(
        planCorpusDocumentWrite({
          documentId,
          jurisdiction,
          ...payload,
          stored: null,
        }).type,
      ).toBe("put");
    }
  });

  test("refuses re-writing the exact write the row records", () => {
    const stored = recordedWrite(documentId, jurisdiction);
    expect(
      planCorpusDocumentWrite({
        documentId,
        jurisdiction,
        ...documentPayload,
        stored,
      }),
    ).toEqual({ type: "skipped-unchanged", written: stored });
  });

  test("writes when the payload differs from the recorded write", () => {
    const stored = recordedWrite(documentId, jurisdiction);
    const changed = {
      ...documentPayload,
      text: `${documentText} Opravené znenie.`,
    };
    // The fixture must express the fault: an unchanged hash would make the
    // equality guard the thing under test trivially pass.
    expect(corpusContentHash(changed)).not.toBe(stored.contentHash);

    expect(
      planCorpusDocumentWrite({ documentId, jurisdiction, ...changed, stored }),
    ).toMatchObject({
      type: "put",
      written: { contentHash: corpusContentHash(changed) },
    });
  });

  test("writes when the recorded write lives under another jurisdiction", () => {
    // Same payload, same hash, different partition: the keys must move, so
    // hash equality alone may not skip the write.
    const stored = recordedWrite(documentId, "CZE");
    const plan = planCorpusDocumentWrite({
      documentId,
      jurisdiction,
      ...documentPayload,
      stored,
    });
    expect(stored.contentHash).toBe(corpusContentHash(documentPayload));
    expect(plan.type).toBe("put");
  });

  test("a row without all four pointer columns records no write", () => {
    expect(
      storedCorpusWrite({
        textS3Key: "legal-corpus/documents/jurisdiction=SVK/x/hash/text.zst",
        normalizedS3Key: null,
        astS3Key: null,
        contentHash: null,
      }),
    ).toBeNull();
    const stored = recordedWrite(documentId, jurisdiction);
    expect(
      storedCorpusWrite({
        textS3Key: stored.textKey,
        normalizedS3Key: stored.sectionsKey,
        astS3Key: stored.astKey,
        contentHash: stored.contentHash,
      }),
    ).toEqual(stored);
  });
});

describe("readCorpusBytesAt", () => {
  const packKey = "legal-corpus/packs/jurisdiction=SVK/01912f6a.stlpack";
  const pack = new Uint8Array(64).map((_, index) => index);
  /** The address of a member of the fake pack, digest and all. */
  const packedAt = (offset: number, length: number): PackedCorpusLocation => ({
    type: "packed",
    packKey,
    offset,
    length,
    sha256: corpusMemberDigest(pack.subarray(offset, offset + length)),
  });
  const fakeRange = async ({
    key,
    offset,
    length,
  }: {
    key: string;
    offset: number;
    length: number;
  }): Promise<Uint8Array> => {
    expect(key).toBe(packKey);
    return await Promise.resolve(pack.subarray(offset, offset + length));
  };
  const neverObject = async (): Promise<Uint8Array> =>
    await Promise.reject(new Error("object read must not run"));
  const neverRange = async (): Promise<Uint8Array> =>
    await Promise.reject(new Error("range read must not run"));

  test("a packed address reads exactly its range through the range reader", async () => {
    const bytes = await readCorpusBytesAt({
      location: packedAt(10, 5),
      maxBytes: 1024,
      signal: new AbortController().signal,
      readObject: neverObject,
      readRange: fakeRange,
      readTombstones: noTombstones,
    });

    expect([...bytes]).toEqual([10, 11, 12, 13, 14]);
  });

  test("a packed address whose length exceeds the ceiling is refused before any read", async () => {
    let ranges = 0;
    const rejection: unknown = await rejectionOf(
      readCorpusBytesAt({
        location: { ...packedAt(0, 1), length: 1025 },
        maxBytes: 1024,
        signal: new AbortController().signal,
        readObject: neverObject,
        readRange: async (options) => {
          ranges += 1;
          return await fakeRange(options);
        },
        readTombstones: noTombstones,
      }),
    );

    expect(rejection).toBeInstanceOf(PayloadBudgetError);
    expect(ranges).toBe(0);
  });

  test("an erased member is refused without asking the store for its bytes", async () => {
    // The pack still holds the bytes — other decisions' payloads live in it
    // — so nothing but the tombstone stands between a reader and them.
    const location = packedAt(10, 5);
    const address = formatCorpusLocation(location);
    const asked: (readonly string[])[] = [];
    let ranges = 0;
    const rejection: unknown = await rejectionOf(
      readCorpusBytesAt({
        location,
        maxBytes: 1024,
        signal: new AbortController().signal,
        readObject: neverObject,
        readRange: async (options) => {
          ranges += 1;
          return await fakeRange(options);
        },
        readTombstones: async (locations) => {
          asked.push(locations);
          return await Promise.resolve(new Set([address]));
        },
      }),
    );

    expect(rejection).toBeInstanceOf(CorpusMemberTombstonedError);
    expect(rejection).toMatchObject({ location: address, refusal: "erased" });
    expect(corpusReadFailureIsPermanent(rejection)).toBe(true);
    expect(ranges).toBe(0);
    expect(asked).toEqual([[address]]);
  });

  describe("a member whose status the store cannot read", () => {
    const failedLookup = async (): Promise<ReadonlySet<string>> =>
      await Promise.reject(new Error("status lookup failed"));

    test("is refused without asking the store for its bytes", async () => {
      const location = packedAt(10, 5);
      let ranges = 0;
      const rejection: unknown = await rejectionOf(
        readCorpusBytesAt({
          location,
          maxBytes: 1024,
          signal: new AbortController().signal,
          readObject: neverObject,
          readRange: async (options) => {
            ranges += 1;
            return await fakeRange(options);
          },
          readTombstones: failedLookup,
        }),
      );

      expect(rejection).toBeInstanceOf(CorpusMemberTombstonedError);
      // Not served now, and not for good: the lookup may answer next time.
      expect(rejection).toMatchObject({
        location: formatCorpusLocation(location),
        refusal: "status-unread",
      });
      expect(corpusReadFailureIsPermanent(rejection)).toBe(false);
      expect(ranges).toBe(0);
    });

    test("reads as an unavailable payload and never calls the fallback", async () => {
      let fallbacks = 0;
      const rejection: unknown = await readCorpusPayloadOrFallback({
        documentId: "d1",
        key: formatCorpusLocation(packedAt(10, 5)),
        step: "test",
        read: async () =>
          await readCorpusBytesAt({
            location: packedAt(10, 5),
            maxBytes: 1024,
            signal: new AbortController().signal,
            readObject: neverObject,
            readRange: fakeRange,
            readTombstones: failedLookup,
          }),
        fallback: () => {
          fallbacks += 1;
          return new Uint8Array([1]);
        },
      })
        .then((payload) => payload)
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(CorpusPayloadUnavailableError);
      expect(classifyCorpusReadFailure(rejection).kind).toBe("unserved");
      expect(fallbacks).toBe(0);
    });
  });

  test("a member whose bytes are not the ones its address names is refused", async () => {
    // A range read that returns the requested byte count still proves
    // nothing about which bytes came back.
    const location = packedAt(10, 5);
    const rejection: unknown = await rejectionOf(
      readCorpusBytesAt({
        location,
        maxBytes: 1024,
        signal: new AbortController().signal,
        readObject: neverObject,
        // The pack was rewritten under the same key: the range is served, but
        // it now holds a different member's bytes.
        readRange: async ({ offset, length }) =>
          await Promise.resolve(pack.subarray(offset + 1, offset + 1 + length)),
        readTombstones: noTombstones,
      }),
    );

    expect(rejection).toBeInstanceOf(CorpusMemberDigestMismatchError);
    expect(rejection).toMatchObject({
      location: formatCorpusLocation(location),
      digest: corpusMemberDigest(pack.subarray(11, 16)),
    });
  });

  test("an object key reads through the bounded object reader", async () => {
    const seen: { key: string; maxBytes: number }[] = [];
    const bytes = await readCorpusBytesAt({
      location: { type: "object", key: "legal-corpus/x/text.zst" },
      maxBytes: 77,
      signal: new AbortController().signal,
      readObject: async ({ key, maxBytes }) => {
        seen.push({ key, maxBytes });
        return await Promise.resolve(new Uint8Array([1, 2, 3]));
      },
      readRange: neverRange,
      readTombstones: noTombstones,
    });

    expect([...bytes]).toEqual([1, 2, 3]);
    expect(seen).toEqual([{ key: "legal-corpus/x/text.zst", maxBytes: 77 }]);
  });

  test("an object key is read without a member status lookup", async () => {
    // Only packed members carry a status; a standalone object is read
    // without asking for one.
    let lookups = 0;
    const bytes = await readCorpusBytesAt({
      location: { type: "object", key: "legal-corpus/x/text.zst" },
      maxBytes: 77,
      signal: new AbortController().signal,
      readObject: async () => await Promise.resolve(new Uint8Array([1, 2, 3])),
      readRange: neverRange,
      readTombstones: async () => {
        lookups += 1;
        return await Promise.reject(new Error("status lookup failed"));
      },
    });

    expect([...bytes]).toEqual([1, 2, 3]);
    expect(lookups).toBe(0);
  });

  test("readCorpusText accepts a packed address as its stored key", async () => {
    // The member bytes are the same zstd frame a standalone object holds.
    const member = zstdCompress("packed corpus text");
    const address = formatCorpusLocation({
      type: "packed",
      packKey,
      offset: 3,
      length: member.byteLength,
      sha256: corpusMemberDigest(member),
    });
    expect(parseCorpusLocation(address)).toMatchObject({ type: "packed" });

    // Only the byte sources are stubbed; the stored value still travels
    // through the reader's own parsing and routing, so the range reader is
    // what must serve it, with the offset and length the address carries.
    const seen: { key: string; offset: number; length: number }[] = [];
    const text = await readCorpusText(address, {
      readObject: neverObject,
      readRange: async ({ key, offset, length }) => {
        seen.push({ key, offset, length });
        return await Promise.resolve(member);
      },
      readTombstones: noTombstones,
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
    });

    expect(text).toBe("packed corpus text");
    expect(seen).toEqual([
      { key: packKey, offset: 3, length: member.byteLength },
    ]);
  });

  test("the packed length check and the object ceiling share the transfer bound", async () => {
    const seen: number[] = [];
    await readCorpusText("legal-corpus/x/text.zst", {
      readObject: async ({ maxBytes }) => {
        seen.push(maxBytes);
        return await Promise.resolve(zstdCompress("x"));
      },
      readTombstones: noTombstones,
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
    });
    // A member at the bound is served as one frame, so the digest the
    // address carries is that frame's.
    const served = zstdCompress("x");
    const atBound = formatCorpusLocation({
      type: "packed",
      packKey,
      offset: 0,
      length: CORPUS_TRANSFER_MAX_BYTES,
      sha256: corpusMemberDigest(served),
    });
    const pastBound = formatCorpusLocation({
      type: "packed",
      packKey,
      offset: 0,
      length: CORPUS_TRANSFER_MAX_BYTES + 1,
      sha256: corpusMemberDigest(served),
    });
    const rangeReads: number[] = [];
    const readRange = async ({ length }: { length: number }) => {
      rangeReads.push(length);
      return await Promise.resolve(served);
    };

    await readCorpusText(atBound, {
      readObject: neverObject,
      readRange,
      readTombstones: noTombstones,
    });
    const rejection: unknown = await rejectionOf(
      readCorpusText(pastBound, {
        readObject: neverObject,
        readRange,
        readTombstones: noTombstones,
      }),
    );

    expect(seen).toEqual([CORPUS_TRANSFER_MAX_BYTES]);
    expect(rangeReads).toEqual([CORPUS_TRANSFER_MAX_BYTES]);
    expect(rejection).toBeInstanceOf(PayloadBudgetError);
  });
});

describe("deleteCorpusDocument", () => {
  const objectKey =
    "legal-corpus/documents/jurisdiction=SVK/d/h/sections.json.zst";
  const packedLocation: PackedCorpusLocation = {
    type: "packed",
    packKey: "legal-corpus/packs/jurisdiction=SVK/01912f6a.stlpack",
    offset: 128,
    length: 64,
    sha256: "e".repeat(64),
  };
  const packedAddress = formatCorpusLocation(packedLocation);
  const decisionId = createSafeId<"caseLawDecision">();

  /** Records what the erasure denied, and when, against the deletes. */
  const recordingErasure = () => {
    const log: string[] = [];
    const tombstoned: CorpusTombstoneEntry[][] = [];
    return {
      log,
      tombstoned,
      tombstone: async (entries: readonly CorpusTombstoneEntry[]) => {
        tombstoned.push([...entries]);
        log.push("tombstone");
        await Promise.resolve();
      },
      deleteObject: async (key: string) => {
        log.push(`delete:${key}`);
        await Promise.resolve();
      },
    };
  };

  test("a packed address is tombstoned instead of deleted, before any DELETE", async () => {
    const erasure = recordingErasure();
    const outcome = await deleteCorpusDocument(
      { textKey: packedAddress, sectionsKey: objectKey, astKey: null },
      {
        tombstone: erasure.tombstone,
        decisionId,
        deleteObject: erasure.deleteObject,
      },
    );

    expect(outcome).toEqual({
      type: "tombstoned",
      deletedKeys: [objectKey],
      tombstoned: [packedLocation],
    });
    expect(erasure.tombstoned).toEqual([
      [{ location: packedLocation, decisionId }],
    ]);
    // The pack itself is never deleted: it carries other decisions'
    // payloads. And the denial lands first, so a caller retrying a failed
    // object delete never finds the member readable in between.
    expect(erasure.log).toEqual(["tombstone", `delete:${objectKey}`]);
  });

  test("plain object keys are deleted and reported as such", async () => {
    const textKey = "legal-corpus/documents/jurisdiction=SVK/d/h/text.zst";
    const astKey = "legal-corpus/documents/jurisdiction=SVK/d/h/ast.json.zst";
    const erasure = recordingErasure();
    const outcome = await deleteCorpusDocument(
      { textKey, sectionsKey: null, astKey },
      {
        tombstone: erasure.tombstone,
        decisionId,
        deleteObject: erasure.deleteObject,
      },
    );

    expect(erasure.log.toSorted()).toEqual(
      [`delete:${textKey}`, `delete:${astKey}`, "tombstone"].toSorted(),
    );
    expect(outcome).toEqual({ type: "deleted", keys: [textKey, astKey] });
    // Nothing was packed, so the erasure denies nothing: a tombstone for a
    // deleted object would outlive the key it names.
    expect(erasure.tombstoned).toEqual([[]]);
  });
});

test("standalone writes repair repeated identities before comparing the stored payload", async () => {
  const invalidAst = {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "synthetic",
      webUrl: "",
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
        id: "p1",
        anchorId: "p1",
        type: "paragraph",
        inlines: [{ type: "text", text: "Body." }],
        plainText: "Body.",
      },
      {
        id: "p2",
        anchorId: "p1",
        type: "paragraph",
        inlines: [{ type: "text", text: "Body." }],
        plainText: "Body.",
      },
    ],
  } satisfies DocumentAst;
  const repaired = v.parse(persistedDocumentAstSchema, invalidAst);
  expect(repaired).not.toEqual(invalidAst);
  expect(
    repaired.blocks.map(({ anchorId, plainText }) => [anchorId, plainText]),
  ).toEqual([
    ["p1", "Body."],
    ["p1-2", "Body."],
  ]);
  const payload = {
    text: "Synthetic decision.",
    sections: null,
    ast: repaired,
  };
  expect(corpusContentHash({ ...payload, ast: invalidAst })).not.toBe(
    corpusContentHash(payload),
  );
  const plan = planCorpusDocumentWrite({
    ...payload,
    documentId: "synthetic",
    jurisdiction: "SVK",
    stored: null,
  });
  if (plan.type !== "put") {
    expect.unreachable("Fixture must carry text");
  }
  // The repaired AST must converge to the already stored document. The
  // aborted signal makes any unintended transfer fail before reaching S3.
  const outcome = (
    await writeCorpusDocument(
      {
        ...payload,
        ast: invalidAst,
        documentId: "synthetic",
        jurisdiction: "SVK",
        stored: plan.written,
      },
      { signal: AbortSignal.abort() },
    )
  ).unwrap();
  expect(outcome).toEqual({ type: "skipped-unchanged", written: plan.written });
});
