import { Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  CITATION_SCOPE_METADATA_KEY,
  citationScopeAstHash,
  citationScopeEnvelope,
  CitationScopesRejectedError,
  validatedCitationScopes,
} from "@stll/case-law-parsers/citation-scopes";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { isDocumentAst } from "@stll/legal-ast/document-ast";
import { withStableBlockAnchors } from "@stll/legal-ast/stable-block-anchors";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { extractDecisionCitations } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { zstdDecompressToStringBounded } from "@/api/lib/compression";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import { writeCaseLawWithdrawalTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
const sourceId = createSafeId<"caseLawSource">();
const packs: EncodedPack[] = [];

const packedCorpus = {
  mode: "canonical",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: async ({ packs: written }) => {
      packs.push(...written);
      return await Promise.resolve(Result.ok(undefined));
    },
  },
  readBytes: {
    readRange: async ({ key, offset, length }) => {
      const pack = packs.find(({ packKey }) => packKey === key);
      if (!pack) {
        throw new Error(`Pack not found: ${key}`);
      }
      return pack.bytes.slice(offset, offset + length);
    },
  },
} satisfies CaseLawCorpusDependencies;

const inlineCorpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("Inline mode must not transfer packs");
    },
  },
} satisfies CaseLawCorpusDependencies;

const opinion = [
  {
    opinionId: "majority",
    blockIds: ["p1"],
    boundaries: "proven",
  },
] as const;

const sourceText = "\u200BSee\u00a0347 U.S. 483. Id. at 495.";
const sourceAst = (documentId: string, body = sourceText): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId, webUrl: "", printUrl: "" },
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
      inlines: [{ type: "text", text: body }],
      plainText: body,
    },
  ],
});

const input = (documentId: string, body = sourceText): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: `No. ${documentId}`,
    sourceDocumentId: documentId,
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: "USA",
    language: "en",
    decisionDate: "2024-03-01",
    fulltext: body,
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: `raw-${documentId}`,
    documentAst: sourceAst(documentId, body),
    citationScopes: opinion,
  });

test.each(["SVK", "CZE"])(
  "%s rejects invalid opinion scopes before storing their envelope",
  async (country) => {
    const documentId = createSafeId<"caseLawDecision">();
    const failed = (
      await Result.tryPromise({
        try: async () =>
          await processDecision({
            input: plainTextIngestionResult({
              ...input(documentId),
              country,
              court:
                country === "CZE"
                  ? "Nejvyšší soud"
                  : "Najvyšší súd Slovenskej republiky",
              courtId: undefined,
              citationScopes: [
                {
                  opinionId: "majority",
                  blockIds: ["missing-block"],
                  boundaries: "proven",
                },
              ],
            }),
            sourceId,
            scopedDb,
            observedAt: new Date("2026-09-27T12:00:00.000Z"),
            observationOrder: 1n,
            corpus: inlineCorpus,
          }),
        catch: (cause) => cause,
      })
    ).andThen((outcome) => outcome);
    if (!Result.isError(failed)) {
      expect.unreachable(
        "A missing block must reject the incoming scope envelope",
      );
    }
    expect(failed.error).toBeInstanceOf(CitationScopesRejectedError);
    if (!(failed.error instanceof CitationScopesRejectedError)) {
      expect.unreachable("Scope rejection retains its structured error");
    }
    expect(failed.error.defect).toBe("unknown-block");
    const rows = await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId));
    expect(rows).toHaveLength(0);
  },
);

const storedAst = async (pack: EncodedPack, decisionId: string) => {
  const entry = pack.entries.find(
    ({ member }) => member.documentId === decisionId && member.kind === "ast",
  );
  if (!entry) {
    throw new Error("Pack lacks the decision AST member");
  }
  const { offset, length } = entry.member;
  const decoded = await zstdDecompressToStringBounded(
    pack.bytes.slice(offset, offset + length),
    10 * 1024 * 1024,
  );
  return JSON.parse(decoded) as unknown;
};

/** Narrows a proxied member to a callable that can be bound to its owner. */
const isCallable = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === "function";

const runBeforeQuery = <T extends object>(
  target: T,
  before: () => Promise<void>,
): T =>
  new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key);
      if (typeof value !== "function") {
        return value;
      }
      if (key === "then") {
        return async (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => {
          await before();
          const settled: unknown = await Reflect.apply(value, object, [
            onFulfilled,
            onRejected,
          ]);
          return settled;
        };
      }
      return (...args: unknown[]) => {
        const out: unknown = Reflect.apply(value, object, args);
        return typeof out === "object" && out !== null
          ? runBeforeQuery(out, before)
          : out;
      };
    },
  });

const wrapLockedSelect = <T extends object>(
  target: T,
  before: () => Promise<void>,
): T =>
  new Proxy(target, {
    get(object, key) {
      const method: unknown = Reflect.get(object, key);
      if (!isCallable(method)) {
        return method;
      }
      if (key === "then") {
        return method.bind(object);
      }
      return (...args: unknown[]) => {
        const out: unknown = Reflect.apply(method, object, args);
        if (typeof out !== "object" || out === null) {
          return out;
        }
        return key === "for"
          ? runBeforeQuery(out, before)
          : wrapLockedSelect(out, before);
      };
    },
  });

/** Publish one competing document after the plan read, before its row lock. */
const withDocumentWinner = (
  winner: (
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  ) => Promise<void>,
): ScopedDb => {
  let pending = true;
  return async (callback) =>
    await db.transaction(async (tx) => {
      const racing = new Proxy(tx, {
        get(object, key) {
          const value: unknown = Reflect.get(object, key);
          if (key === "select" && typeof value === "function") {
            return (...args: unknown[]) => {
              const builder: unknown = Reflect.apply(value, object, args);
              if (typeof builder !== "object" || builder === null) {
                return builder;
              }
              return wrapLockedSelect(builder, async () => {
                if (pending) {
                  pending = false;
                  await winner(tx);
                }
              });
            };
          }
          return isCallable(value) ? value.bind(object) : value;
        },
      });
      return await callback(testTransaction(racing));
    });
};

/** Publish a competing document after identity resolution, before scope reuse. */
const withScopeReadWinner = (
  winner: (
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  ) => Promise<void>,
): ScopedDb => {
  let pending = true;
  return async (callback) =>
    await db.transaction(async (tx) => {
      const racing = new Proxy(tx, {
        get(object, key) {
          const value: unknown = Reflect.get(object, key);
          if (key === "select" && typeof value === "function") {
            return (...args: unknown[]) => {
              const builder: unknown = Reflect.apply(value, object, args);
              const fields = args.at(0);
              if (
                !pending ||
                typeof fields !== "object" ||
                fields === null ||
                !("documentAst" in fields) ||
                !("astS3Key" in fields) ||
                !("metadata" in fields) ||
                typeof builder !== "object" ||
                builder === null
              ) {
                return builder;
              }
              return runBeforeQuery(builder, async () => {
                pending = false;
                await winner(tx);
              });
            };
          }
          return isCallable(value) ? value.bind(object) : value;
        },
      });
      return await callback(testTransaction(racing));
    });
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `annotation-storage-${sourceId}`,
    name: "Annotation storage test",
  });
});

afterAll(async () => {
  await client.close();
});

test.each([
  ["inline Postgres", inlineCorpus],
  ["packed corpus", packedCorpus],
] as const)(
  "persists annotated AST and verified scope through %s",
  async (_name, corpus) => {
    const documentId = createSafeId<"caseLawDecision">();
    const outcome = (
      await processDecision({
        input: input(documentId),
        observationOrder: 1n,
        sourceId,
        scopedDb,
        observedAt: new Date("2026-09-27T12:00:00.000Z"),
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        corpus,
      })
    ).unwrap();
    expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);

    const row =
      (
        await db
          .select({
            id: caseLawDecisions.id,
            metadata: caseLawDecisions.metadata,
            documentAst: caseLawDecisions.documentAst,
            astS3Key: caseLawDecisions.astS3Key,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceDocumentId, documentId))
      ).at(0) ?? expect.unreachable();

    const documentAst =
      corpus.mode === "off"
        ? row.documentAst
        : await storedAst(packs.at(-1) ?? expect.unreachable(), row.id);
    expect(isDocumentAst(documentAst)).toBe(true);
    if (!isDocumentAst(documentAst)) {
      throw new Error("Stored document must be a valid AST");
    }
    if (corpus.mode === "canonical") {
      expect(row.documentAst).toBeNull();
      expect(
        parseCorpusLocation(row.astS3Key ?? expect.unreachable()).type,
      ).toBe("packed");
    }
    const envelope = (row.metadata ?? expect.unreachable())[
      CITATION_SCOPE_METADATA_KEY
    ];
    expect(envelope).toMatchObject({ version: 1, opinions: opinion });
    const verified = validatedCitationScopes(
      row.metadata ?? expect.unreachable(),
      documentAst,
    );
    if (Result.isError(verified)) {
      throw verified.error;
    }
    expect(verified.value).toEqual(opinion);
    expect(envelope).toMatchObject({
      astHash: citationScopeAstHash(documentAst),
    });

    const paragraph = documentAst.blocks.at(0);
    expect(paragraph?.type === "paragraph" ? paragraph.plainText : null).toBe(
      "See 347 U.S. 483. Id. at 495.",
    );
    if (paragraph?.type !== "paragraph") {
      throw new Error("Stored document must retain its paragraph");
    }
    expect(paragraph.inlines.some((inline) => inline.type === "citation")).toBe(
      true,
    );
    const reparsed = extractDecisionCitations({
      country: "USA",
      sourceKey: "us-courtlistener",
      sections: [],
      documentAst,
      citationScopes: verified.value,
    });
    if (Result.isError(reparsed)) {
      throw reparsed.error;
    }
    expect(reparsed.value.documentAst).toEqual(documentAst);

    if (corpus.mode === "canonical") {
      const { citationScopes: _scopes, ...withoutScopes } = input(documentId);
      const refreshed = (
        await processDecision({
          input: {
            ...withoutScopes,
            rawHash: `raw-${documentId}-refresh`,
            fulltext: undefined,
            documentAst: {},
            metadata: { refreshed: true },
          },
          observationOrder: 2n,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-09-27T12:00:01.000Z"),
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          corpus,
        })
      ).unwrap();
      expect(refreshed.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      const after =
        (
          await db
            .select({
              metadata: caseLawDecisions.metadata,
              documentAst: caseLawDecisions.documentAst,
              astS3Key: caseLawDecisions.astS3Key,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, row.id))
        ).at(0) ?? expect.unreachable();
      expect(after.metadata).toMatchObject({
        refreshed: true,
        [CITATION_SCOPE_METADATA_KEY]: envelope,
      });
      expect(after.documentAst).toBeNull();
      expect(after.astS3Key).toBe(row.astS3Key);
      const retainedAst = await storedAst(
        packs.at(-1) ?? expect.unreachable(),
        row.id,
      );
      const retained = validatedCitationScopes(
        after.metadata ?? expect.unreachable(),
        retainedAst,
      );
      if (Result.isError(retained)) {
        throw retained.error;
      }
      expect(retained.value).toEqual(opinion);

      // Once readers refuse the stored document there is nothing to check the
      // scopes against, and its own refresh must not fail for good.
      await scopedDb(async (tx) => {
        await writeCaseLawWithdrawalTombstonesTx(tx, {
          decisionId: row.id,
          addresses: [after.astS3Key],
        });
      });
      const refusedRefresh = (
        await processDecision({
          input: {
            ...withoutScopes,
            rawHash: `raw-${documentId}-refused`,
            fulltext: undefined,
            documentAst: {},
            metadata: { refreshed: false },
          },
          observationOrder: 3n,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-09-27T12:00:02.000Z"),
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          corpus,
        })
      ).unwrap();
      expect(refusedRefresh.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      expect(
        (
          await db
            .select({
              metadata: caseLawDecisions.metadata,
              astS3Key: caseLawDecisions.astS3Key,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, row.id))
        ).at(0),
      ).toMatchObject({
        astS3Key: row.astS3Key,
        metadata: {
          refreshed: false,
          [CITATION_SCOPE_METADATA_KEY]: envelope,
        },
      });
    }
  },
);

test("a changed document and its replay retain annotations without graph rows", async () => {
  const documentId = createSafeId<"caseLawDecision">();
  const first = input(documentId);
  const changed = plainTextIngestionResult({
    ...input(documentId, `${sourceText} See 347 U.S. 483.`),
    rawHash: `${first.rawHash}-changed`,
  });
  for (const [order, observation] of [first, changed, changed].entries()) {
    const outcome = (
      await processDecision({
        input: observation,
        observationOrder: BigInt(order + 1),
        sourceId,
        scopedDb,
        observedAt: new Date(`2026-09-27T12:00:0${order}.000Z`),
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        corpus: inlineCorpus,
      })
    ).unwrap();
    expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  }

  const row =
    (
      await db
        .select({
          id: caseLawDecisions.id,
          documentAst: caseLawDecisions.documentAst,
          metadata: caseLawDecisions.metadata,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId))
    ).at(0) ?? expect.unreachable();
  const verified = validatedCitationScopes(
    row.metadata ?? expect.unreachable(),
    row.documentAst,
  );
  if (Result.isError(verified)) {
    throw verified.error;
  }
  expect(verified.value).toEqual(opinion);
  if (!isDocumentAst(row.documentAst)) {
    throw new Error("Changed document must retain its AST");
  }
  const paragraph = row.documentAst.blocks.at(0);
  expect(
    paragraph?.type === "paragraph"
      ? paragraph.inlines.filter((inline) => inline.type === "citation").length
      : null,
  ).toBeGreaterThanOrEqual(3);
  expect(
    await db
      .select({ id: caseLawCitations.id })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, row.id)),
  ).toHaveLength(0);
});

test("a metadata-only refresh preserves the stored AST and its scope envelope", async () => {
  const documentId = createSafeId<"caseLawDecision">();
  const first = input(documentId);
  const initial = (
    await processDecision({
      input: first,
      observationOrder: 1n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-09-27T12:00:00.000Z"),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: inlineCorpus,
    })
  ).unwrap();
  expect(initial.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const before =
    (
      await db
        .select({
          metadata: caseLawDecisions.metadata,
          documentAst: caseLawDecisions.documentAst,
          sourceHash: caseLawDecisions.sourceHash,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId))
    ).at(0) ?? expect.unreachable();

  const { citationScopes: _scopes, ...withoutScopes } = first;
  const refreshed = (
    await processDecision({
      input: {
        ...withoutScopes,
        rawHash: `${first.rawHash}-refresh`,
        fulltext: undefined,
        documentAst: {},
        metadata: { refreshed: true },
      },
      observationOrder: 2n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-09-27T12:00:01.000Z"),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: inlineCorpus,
    })
  ).unwrap();
  expect(refreshed.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const after =
    (
      await db
        .select({
          metadata: caseLawDecisions.metadata,
          documentAst: caseLawDecisions.documentAst,
          sourceHash: caseLawDecisions.sourceHash,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId))
    ).at(0) ?? expect.unreachable();
  expect(after.sourceHash).not.toBe(before.sourceHash);
  expect(after.documentAst).toEqual(before.documentAst);
  expect(after.metadata).toMatchObject({
    refreshed: true,
    [CITATION_SCOPE_METADATA_KEY]: (before.metadata ?? expect.unreachable())[
      CITATION_SCOPE_METADATA_KEY
    ],
  });
  const checked = validatedCitationScopes(
    after.metadata ?? expect.unreachable(),
    after.documentAst,
  );
  if (Result.isError(checked)) {
    throw checked.error;
  }
  expect(checked.value).toEqual(opinion);
});

/** A row as a finished withdrawal leaves it; these fixtures store inline. */
const EMPTIED_DOCUMENT = {
  fulltext: null,
  sections: null,
  documentAst: null,
  contentHash: null,
} as const;

test.each([
  ["still stores its document keeps its scopes", "stored"],
  ["is emptied drops the scopes of its document", "emptied"],
] as const)(
  "a metadata-only refresh of a withdrawn decision that %s",
  async (_outcome, row) => {
    const documentId = createSafeId<"caseLawDecision">();
    const first = input(documentId);
    const { citationScopes: _scopes, ...withoutScopes } = first;
    const observations = [
      first,
      {
        ...withoutScopes,
        rawHash: `${first.rawHash}-refresh`,
        fulltext: undefined,
        documentAst: {},
        metadata: { refreshed: true },
      },
    ];
    const ofDecision = eq(caseLawDecisions.sourceDocumentId, documentId);
    const withdrawnAt = new Date("2026-09-27T12:00:00.500Z");
    const stored = async () =>
      (
        await db
          .select({
            metadata: caseLawDecisions.metadata,
            documentAst: caseLawDecisions.documentAst,
            textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
          })
          .from(caseLawDecisions)
          .where(ofDecision)
      ).at(0) ?? expect.unreachable();
    const observe = async (index: 0 | 1) =>
      (
        await processDecision({
          input: observations[index] ?? expect.unreachable(),
          observationOrder: BigInt(index + 1),
          sourceId,
          scopedDb,
          observedAt: new Date(`2026-09-27T12:00:0${index}.000Z`),
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          corpus: inlineCorpus,
        })
      ).unwrap();

    await observe(0);
    await db
      .update(caseLawDecisions)
      .set({
        textWithdrawnAt: withdrawnAt,
        ...(row === "emptied" ? EMPTIED_DOCUMENT : {}),
      })
      .where(ofDecision);
    const before = await stored();
    const scopes = (before.metadata ?? expect.unreachable())[
      CITATION_SCOPE_METADATA_KEY
    ];
    expect(scopes).toBeDefined();

    expect((await observe(1)).status).toBe(PROCESS_DECISION_STATUS.COMPLETE);

    const after = await stored();
    expect(after.textWithdrawnAt).toEqual(withdrawnAt);
    // An emptied row takes the refresh's own AST, which has no blocks.
    expect(after.documentAst).toEqual(
      row === "emptied" ? {} : before.documentAst,
    );
    expect(after.metadata).toMatchObject({ refreshed: true });
    expect(after.metadata?.[CITATION_SCOPE_METADATA_KEY]).toEqual(
      row === "emptied" ? undefined : scopes,
    );
  },
);

test("a metadata-only refresh rejects a stored scope whose AST hash is stale", async () => {
  const documentId = createSafeId<"caseLawDecision">();
  const first = input(documentId);
  (
    await processDecision({
      input: first,
      observationOrder: 1n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-09-27T12:00:00.000Z"),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: inlineCorpus,
    })
  ).unwrap();
  const before =
    (
      await db
        .select({
          id: caseLawDecisions.id,
          metadata: caseLawDecisions.metadata,
          sourceHash: caseLawDecisions.sourceHash,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId))
    ).at(0) ?? expect.unreachable();
  const envelope = (before.metadata ?? expect.unreachable())[
    CITATION_SCOPE_METADATA_KEY
  ];
  if (typeof envelope !== "object" || envelope === null) {
    throw new Error("Initial row must have a scope envelope");
  }
  await db
    .update(caseLawDecisions)
    .set({
      metadata: {
        ...before.metadata,
        [CITATION_SCOPE_METADATA_KEY]: { ...envelope, astHash: "0".repeat(64) },
      },
    })
    .where(eq(caseLawDecisions.id, before.id));

  const { citationScopes: _scopes, ...withoutScopes } = first;
  const rejection: unknown = await processDecision({
    input: {
      ...withoutScopes,
      rawHash: `${first.rawHash}-refresh`,
      fulltext: undefined,
      documentAst: {},
      metadata: { refreshed: true },
    },
    observationOrder: 2n,
    sourceId,
    scopedDb,
    observedAt: new Date("2026-09-27T12:00:01.000Z"),
    refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
    corpus: inlineCorpus,
  })
    .then((outcome) => (outcome.isErr() ? outcome.error : null))
    .catch((error: unknown) => error);
  expect(rejection).toMatchObject({
    defect: "ast-hash-mismatch",
    message: expect.stringContaining("ast-hash-mismatch"),
  });
  const after =
    (
      await db
        .select({ sourceHash: caseLawDecisions.sourceHash })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, before.id))
    ).at(0) ?? expect.unreachable();
  expect(after.sourceHash).toBe(before.sourceHash);
});

test("a metadata refresh retries when a full document wins before the row lock", async () => {
  const documentId = createSafeId<"caseLawDecision">();
  const full = input(documentId);
  const { citationScopes: _scopes, ...withoutScopes } = full;
  const listing = {
    ...withoutScopes,
    fulltext: undefined,
    documentAst: {},
  };
  (
    await processDecision({
      input: listing,
      observationOrder: 1n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-09-27T12:00:00.000Z"),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: inlineCorpus,
    })
  ).unwrap();
  const stored =
    (
      await db
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId))
    ).at(0) ?? expect.unreachable();
  const sanitized = sanitizeResult(full).unwrap();
  if (!isDocumentAst(sanitized.documentAst)) {
    throw new Error("Winner fixture must have a sanitized AST");
  }
  const extracted = extractDecisionCitations({
    country: "USA",
    sourceKey: "us-courtlistener",
    sections: [],
    documentAst: sanitized.documentAst,
    citationScopes: opinion,
  });
  if (Result.isError(extracted)) {
    throw extracted.error;
  }
  const winningAst = extracted.value.documentAst ?? expect.unreachable();
  const winningEnvelope = citationScopeEnvelope(winningAst, opinion);
  let published = false;
  const racing = withDocumentWinner(async (tx) => {
    published = true;
    await tx
      .update(caseLawDecisions)
      .set({
        documentAst: winningAst,
        fulltext: "See 347 U.S. 483. Id. at 495.",
        metadata: { [CITATION_SCOPE_METADATA_KEY]: winningEnvelope },
      })
      .where(eq(caseLawDecisions.id, stored.id));
  });

  const refreshed = (
    await processDecision({
      input: {
        ...listing,
        rawHash: `${full.rawHash}-refresh`,
        metadata: { refreshed: true },
      },
      observationOrder: 2n,
      sourceId,
      scopedDb: racing,
      observedAt: new Date("2026-09-27T12:00:01.000Z"),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: inlineCorpus,
    })
  ).unwrap();
  expect(published).toBe(true);
  expect(refreshed.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const after =
    (
      await db
        .select({
          metadata: caseLawDecisions.metadata,
          documentAst: caseLawDecisions.documentAst,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, stored.id))
    ).at(0) ?? expect.unreachable();
  expect(after.documentAst).toEqual(winningAst);
  expect(after.metadata).toMatchObject({
    refreshed: true,
    [CITATION_SCOPE_METADATA_KEY]: winningEnvelope,
  });
  const checked = validatedCitationScopes(
    after.metadata ?? expect.unreachable(),
    after.documentAst,
  );
  if (Result.isError(checked)) {
    throw checked.error;
  }
  expect(checked.value).toEqual(opinion);
});

test("a metadata refresh retries when a document wins before the scope read", async () => {
  const documentId = createSafeId<"caseLawDecision">();
  const first = input(documentId);
  (
    await processDecision({
      input: first,
      observationOrder: 1n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-09-27T12:00:00.000Z"),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: inlineCorpus,
    })
  ).unwrap();
  const stored =
    (
      await db
        .select({
          id: caseLawDecisions.id,
          metadata: caseLawDecisions.metadata,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId))
    ).at(0) ?? expect.unreachable();
  const winning = input(documentId, `${sourceText} See 410 U.S. 113.`);
  const sanitized = sanitizeResult(winning).unwrap();
  if (!isDocumentAst(sanitized.documentAst)) {
    throw new Error("Winner fixture must have a sanitized AST");
  }
  const extracted = extractDecisionCitations({
    country: "USA",
    sourceKey: "us-courtlistener",
    sections: [],
    documentAst: sanitized.documentAst,
    citationScopes: opinion,
  });
  if (Result.isError(extracted)) {
    throw extracted.error;
  }
  const winningAst = extracted.value.documentAst ?? expect.unreachable();
  const winningEnvelope = citationScopeEnvelope(winningAst, opinion);
  expect(winningEnvelope).not.toEqual(
    (stored.metadata ?? expect.unreachable())[CITATION_SCOPE_METADATA_KEY],
  );
  let published = false;
  const racing = withScopeReadWinner(async (tx) => {
    published = true;
    await tx
      .update(caseLawDecisions)
      .set({
        documentAst: winningAst,
        fulltext: sanitized.fulltext,
        metadata: { [CITATION_SCOPE_METADATA_KEY]: winningEnvelope },
      })
      .where(eq(caseLawDecisions.id, stored.id));
  });
  const { citationScopes: _scopes, ...withoutScopes } = first;
  const refreshed = (
    await processDecision({
      input: {
        ...withoutScopes,
        rawHash: `${first.rawHash}-refresh`,
        fulltext: undefined,
        documentAst: {},
        metadata: { refreshed: true },
      },
      observationOrder: 2n,
      sourceId,
      scopedDb: racing,
      observedAt: new Date("2026-09-27T12:00:01.000Z"),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus: inlineCorpus,
    })
  ).unwrap();
  expect(published).toBe(true);
  expect(refreshed.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const after =
    (
      await db
        .select({
          documentAst: caseLawDecisions.documentAst,
          metadata: caseLawDecisions.metadata,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, stored.id))
    ).at(0) ?? expect.unreachable();
  expect(after.documentAst).toEqual(winningAst);
  expect(after.metadata).toMatchObject({
    refreshed: true,
    [CITATION_SCOPE_METADATA_KEY]: winningEnvelope,
  });
});

test.each([inlineCorpus, packedCorpus])(
  "the pipeline stores late head matter and reports its degradation ($mode)",
  async (corpus) => {
    const documentId = createSafeId<"caseLawDecision">();
    const ast = sourceAst(documentId, "Decision text.");
    const first = ast.blocks.at(0);
    if (first?.type !== "paragraph") {
      expect.unreachable("Fixture contains a paragraph");
    }
    ast.blocks.push({ ...first, id: "p2", anchorId: "p2", role: "apparatus" });
    expect(isDocumentAst(ast)).toBe(false);
    // Stored as written, apart from the anchors ingestion makes stable.
    const expected = withStableBlockAnchors(ast);
    const report = spyOn(logger, "warn");
    try {
      const outcome = (
        await processDecision({
          input: plainTextIngestionResult({
            ...input(documentId, "Decision text."),
            parserVersion: 37,
            documentAst: ast,
          }),
          sourceId,
          scopedDb,
          observedAt: new Date("2026-10-26T10:00:00Z"),
          observationOrder: 1n,
          corpus,
        })
      ).unwrap();
      expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      expect(report).toHaveBeenCalledWith(
        "case_law.ingestion.ast_head_matter_order",
        expect.objectContaining({
          source: "test",
          parserVersion: 37,
          lateBlockCount: 1,
        }),
      );
      const row = (
        await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceDocumentId, documentId))
      ).at(0);
      expect(row).toBeDefined();
      if (row === undefined) {
        expect.unreachable("Rejected structure must not drop the decision");
      }
      if (corpus.mode === "off") {
        expect(row.fulltext).toBe("Decision text.");
        expect(row.documentAst).toEqual(expected);
      } else {
        const pack = packs.at(-1);
        if (pack === undefined) {
          expect.unreachable("Canonical mode stores a pack");
        }
        expect(await storedAst(pack, row.id)).toEqual(expected);
        const textEntry = pack.entries.find(
          ({ member }) =>
            member.documentId === row.id && member.kind === "text",
        );
        if (textEntry === undefined) {
          expect.unreachable("Text remains in the canonical pack");
        }
        expect(
          await zstdDecompressToStringBounded(
            pack.bytes.slice(
              textEntry.member.offset,
              textEntry.member.offset + textEntry.member.length,
            ),
            1024,
          ),
        ).toBe("Decision text.");
      }
    } finally {
      report.mockRestore();
    }
  },
);

test.each([inlineCorpus, packedCorpus])(
  "opinion scopes over late head matter are stored against the stored blocks ($mode)",
  async (corpus) => {
    const documentId = createSafeId<"caseLawDecision">();
    const ast = sourceAst(documentId, "Decision text.");
    const body = ast.blocks.at(0);
    if (body?.type !== "paragraph") {
      expect.unreachable("Fixture contains a paragraph");
    }
    ast.blocks.push({
      ...body,
      id: "p2",
      anchorId: "p2",
      inlines: [{ type: "text", text: "Counsel of record." }],
      plainText: "Counsel of record.",
      role: "apparatus",
    });
    expect(isDocumentAst(ast)).toBe(false);
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const outcome = (
        await processDecision({
          input: plainTextIngestionResult({
            ...input(documentId, "Decision text."),
            documentAst: ast,
            citationScopes: opinion,
          }),
          sourceId,
          scopedDb,
          observedAt: new Date("2026-10-26T10:00:00Z"),
          observationOrder: 1n,
          corpus,
        })
      ).unwrap();
      expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      expect(warn).toHaveBeenCalledWith(
        "case_law.ingestion.ast_head_matter_order",
        expect.objectContaining({ lateBlockCount: 1 }),
      );
      const row = (
        await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceDocumentId, documentId))
      ).at(0);
      if (row === undefined) {
        expect.unreachable("The decision is stored");
      }
      const stored: unknown =
        corpus.mode === "off"
          ? row.documentAst
          : await storedAst(
              packs.at(-1) ??
                expect.unreachable("Canonical mode stores a pack"),
              row.id,
            );
      // Stored as written, apart from the anchors ingestion makes stable;
      // the scopes name block ids, which those anchors leave alone.
      expect(stored).toEqual(withStableBlockAnchors(ast));
      if (!isRecord(stored)) {
        expect.unreachable("The stored AST is an object");
      }
      const metadata = row.metadata ?? expect.unreachable("Metadata stored");
      expect(metadata[CITATION_SCOPE_METADATA_KEY]).toEqual(
        expect.objectContaining({ astHash: citationScopeAstHash(stored) }),
      );
      const verified = validatedCitationScopes(metadata, stored);
      if (Result.isError(verified)) {
        expect.unreachable(`Stored scopes validate: ${verified.error.defect}`);
      }
      expect(verified.value).toEqual(opinion);
    } finally {
      warn.mockRestore();
    }
  },
);

test("the pipeline stores a reader-valid AST unchanged apart from stable anchors", async () => {
  const documentId = createSafeId<"caseLawDecision">();
  const decision = input(documentId, "Decision text.");
  (
    await processDecision({
      input: decision,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-10-26T10:00:00Z"),
      observationOrder: 1n,
      corpus: inlineCorpus,
    })
  ).unwrap();
  const row = (
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId))
  ).at(0);
  const written = decision.documentAst;
  if (!isDocumentAst(written)) {
    expect.unreachable("The fixture is a reader-valid AST");
  }
  expect(row?.documentAst).toEqual(withStableBlockAnchors(written));
});

test("a pending mirror replay retains readable late head matter", async () => {
  const documentId = createSafeId<"caseLawDecision">();
  const decision = input(documentId, "Decision text.");
  (
    await processDecision({
      input: decision,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-10-26T10:00:00Z"),
      observationOrder: 1n,
      corpus: inlineCorpus,
    })
  ).unwrap();
  const block = decision.documentAst.blocks.at(0);
  if (block?.type !== "paragraph") {
    expect.unreachable("Fixture has a paragraph");
  }
  const invalid = sourceAst(documentId, "Decision text.");
  invalid.blocks.push({
    ...block,
    id: "p2",
    anchorId: "p2",
    role: "apparatus",
  });
  expect(isDocumentAst(invalid)).toBe(false);
  await db
    .update(caseLawDecisions)
    .set({
      documentAst: invalid,
      metadata: {},
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
      parserVersion: 37,
    })
    .where(eq(caseLawDecisions.sourceDocumentId, documentId));
  (
    await processDecision({
      input: plainTextIngestionResult({
        ...decision,
        rawHash: `refresh-${documentId}`,
        fulltext: undefined,
        documentAst: {},
        citationScopes: undefined,
      }),
      sourceId,
      scopedDb,
      observedAt: new Date("2026-10-26T10:01:00Z"),
      observationOrder: 2n,
      corpus: inlineCorpus,
      refresh: DECISION_REFRESH.ALWAYS,
    })
  ).unwrap();
  const row = (
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId))
  ).at(0);
  expect(row?.fulltext).toBe("Decision text.");
  expect(row?.documentAst).toEqual(invalid);
  const refreshed = (
    await processDecision({
      input: plainTextIngestionResult({
        ...decision,
        rawHash: `second-refresh-${documentId}`,
        fulltext: undefined,
        documentAst: {},
        citationScopes: undefined,
      }),
      sourceId,
      scopedDb,
      observedAt: new Date("2026-10-26T10:02:00Z"),
      observationOrder: 3n,
      corpus: inlineCorpus,
      refresh: DECISION_REFRESH.ALWAYS,
    })
  ).unwrap();
  expect(refreshed.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  expect(row?.metadata?.[CITATION_SCOPE_METADATA_KEY]).toBeUndefined();
  const afterRefresh = (
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId))
  ).at(0);
  expect(afterRefresh?.fulltext).toBe("Decision text.");
  expect(afterRefresh?.documentAst).toEqual(invalid);
  expect(afterRefresh?.metadata?.[CITATION_SCOPE_METADATA_KEY]).toBeUndefined();
});
