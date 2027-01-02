import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import type { RawIngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { EMPTY_AST } from "@stll/legal-ast/document-types";
import { propertyTestTimeout } from "@stll/property-testing";
import { deferred, settledWithin } from "@stll/test-kit";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { observeDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  attachToHeldDecision,
  type AttachToHeldDecisionOptions,
  previewHostIdentifierChange,
} from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { writeOwnedRawPayload } from "@/api/handlers/case-law/ingestion/pipeline/raw-payload";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { legacyTrustedUsaCourts } from "@/api/lib/case-law/decision-court-identity";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { UNPERSISTABLE_DECISION_FIELDS } from "@/api/lib/errors/tagged-errors";
import {
  type CollectionDocumentPart,
  collectionDocumentPartSchema,
  decodeCollectionDocumentBody,
} from "@/api/lib/legal-search/collection-document-part";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import {
  openRawSourceWriteWindow,
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { logger } from "@/api/lib/observability/logger";
import { WITHHELD_DESCRIPTOR } from "@/api/tests/helpers/controlled-source-row";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
}, propertyTestTimeout(120_000));
afterAll(async () => await client.close());
const court =
  legacyTrustedUsaCourts().at(0) ?? panic("USA fixture court is absent");
const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("Offline fixture must not transfer corpus packs");
    },
  },
} satisfies CaseLawCorpusDependencies;

const fixture = async (index: number) => {
  const source = async () => {
    const id = createSafeId<"caseLawSource">();
    const adapterKey = `split-collection-${id}`;
    await db
      .insert(caseLawSources)
      .values({ id, adapterKey, name: "Split collection fixture" });
    return { id, adapterKey };
  };
  const publisher = await source();
  const collection = await source();
  const metadataSchema = v.object({ part: collectionDocumentPartSchema });
  const declaration = {
    hostAdapterKeys: [publisher.adapterKey],
    metadataKey: "collectionFixture",
    metadataSchema,
    documentPartSchema: v.pipe(
      metadataSchema,
      v.transform(({ part }) => part),
    ),
    declaredIdentifierTypes: [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION],
    docketHeldUnderOtherDate: "park-for-review",
  } as const satisfies HeldDecisionAttachment<string>;
  const objects = new Map<string, Uint8Array>();
  const payloadWriter: AttachToHeldDecisionOptions["rawPayloadWriter"] =
    async ({ result, sourceId, ownerId, onWriteStart }) => {
      const data = result.sourceRawBytes ?? result.sourceRaw;
      if (data === undefined) {
        return Result.ok(undefined);
      }
      const key = rawSourcePayloadKey({
        owner: {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId,
          documentId: ownerId,
        },
        data,
      });
      if (!objects.has(key)) {
        onWriteStart?.();
        objects.set(
          key,
          typeof data === "string" ? new TextEncoder().encode(data) : data,
        );
      }
      return Result.ok(key);
    };
  const scopedDb = createIngestionRoleScopedDb(db);
  let order = 0;
  type PartInputOptions = {
    post: string;
    ordinal: number;
    text: string;
    part?: CollectionDocumentPart;
    ecli?: string;
  };
  const input = ({ post, ordinal, text, part, ecli }: PartInputOptions) => {
    const descriptor =
      part ??
      ({
        extent: "section",
        sectionNumber: ordinal,
        firstBlock: 1,
        afterLastBlock: 2,
        collectionLabel: "No. 12",
        legalSentence: null,
        keywords: [`Subject ${ordinal}`],
      } as const satisfies CollectionDocumentPart);
    const blocks = ["Common report prefix", text, "Common report suffix"].map(
      (plainText, n) =>
        ({
          type: "paragraph",
          id: `p${n}`,
          anchorId: `a${n}`,
          number: n + 1,
          plainText,
          inlines: [{ type: "text", text: plainText }],
        }) satisfies Block,
    );
    const documentAst = {
      version: 1,
      source: {
        system: "split-reporter",
        documentId: post,
        webUrl: `https://example.test/${post}`,
        printUrl: `https://example.test/${post}`,
      },
      metadata: {
        caseNumber: `24-${index}`,
        ecli: ecli ?? null,
        court: court.name,
        decisionDate: "2024-01-01",
        decisionType: "Judgment",
        keywords: [],
        statutes: [],
      },
      blocks,
    } satisfies DocumentAst;
    return {
      country: "USA",
      language: "en",
      court: court.name,
      courtId: court.courtId,
      caseNumber: `24-${index}`,
      decisionDate: "2024-01-01",
      sourceDocumentId: post,
      sourceUrl: `https://example.test/${post}`,
      documentAst,
      fulltext: blocks.map(({ plainText }) => plainText).join("\n"),
      rawHash: `${post}:${text}`,
      metadata: { collectionFixture: { part: descriptor } },
      ...(ecli === undefined ? {} : { ecli }),
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    } satisfies RawIngestionResult;
  };
  const ingestOutcome = async (
    item: RawIngestionResult,
    role: "collection" | "publisher" = "collection",
    options: {
      scopedDb?: ScopedDb;
      writer?: AttachToHeldDecisionOptions["rawPayloadWriter"];
      attachment?: HeldDecisionAttachment<string>;
    } = {},
  ) => {
    order += 1;
    const producer = role === "collection" ? collection : publisher;
    const contract = {
      ...sourceContractForAdapter(producer.adapterKey),
      heldDecisionAttachment:
        role === "collection" ? (options.attachment ?? declaration) : null,
    };
    return await processDecision(
      {
        input: plainTextIngestionResult(item),
        sourceId: producer.id,
        scopedDb: options.scopedDb ?? scopedDb,
        observedAt: new Date(Date.UTC(2026, 10, 19, 10, 0, order)),
        observationOrder: BigInt(order),
        corpus,
        heldDecisionPayloadWriter: options.writer ?? payloadWriter,
      },
      async () => await Promise.resolve(contract),
    );
  };
  const ingest = async (...args: Parameters<typeof ingestOutcome>) =>
    (await ingestOutcome(...args)).unwrap();
  const rows = async () =>
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, collection.id));
  const parts = async () =>
    await db
      .select()
      .from(caseLawHeldDecisionAttachments)
      .where(eq(caseLawHeldDecisionAttachments.sourceId, collection.id));
  return {
    publisher,
    collection,
    ingestOutcome,
    declaration,
    scopedDb,
    objects,
    input,
    ingest,
    rows,
    parts,
  };
};

test("a non-Czech own-first report retains distinct posts without inventing reporter citations", async () => {
  const f = await fixture(11);
  expect(
    (
      await f.ingest(
        f.input({ post: "first", ordinal: 1, text: "First section" }),
      )
    ).status,
  ).toBe("complete");
  const own = (await f.rows()).at(0) ?? panic("Own report was not inserted");
  const self =
    (await f.parts()).at(0) ?? panic("Self-part was not persisted atomically");
  expect(self.hostDecisionId).toBe(own.id);
  expect(self.sourceDocumentId).toBe("first");
  expect(self.documentPart?.extent).toBe("section");
  await f.ingest(
    f.input({ post: "second", ordinal: 2, text: "Second section" }),
  );
  expect(await f.rows()).toEqual([own]);
  const parts = await f.parts();
  expect(parts).toHaveLength(2);
  expect(parts.every(({ hostDecisionId }) => hostDecisionId === own.id)).toBe(
    true,
  );
  expect(
    parts.every(({ declaredIdentifiers }) => declaredIdentifiers.length === 0),
  ).toBe(true);
  const decoded = parts.map(({ documentBodyS3Key }) => {
    const bytes =
      f.objects.get(documentBodyS3Key ?? "") ?? panic("Part snapshot missing");
    return decodeCollectionDocumentBody(bytes).unwrap().text;
  });
  expect(decoded).toContain(
    "Common report prefix\nFirst section\nCommon report suffix",
  );
  expect(decoded).toContain(
    "Common report prefix\nSecond section\nCommon report suffix",
  );
  const objectCount = f.objects.size;
  await f.ingest(
    f.input({ post: "second", ordinal: 2, text: "Second section" }),
  );
  expect(await f.parts()).toEqual(parts);
  expect(f.objects.size).toBe(objectCount);
  const reparsed = {
    ...f.input({
      post: "second",
      ordinal: 2,
      text: "Corrected section extraction",
    }),
    rawHash: f.input({ post: "second", ordinal: 2, text: "Second section" })
      .rawHash,
  };
  await f.ingest(reparsed);
  const repaired =
    (await f.parts()).find(
      ({ sourceDocumentId }) => sourceDocumentId === "second",
    ) ?? panic("Reparsed post absent");
  const repairedBytes =
    f.objects.get(repaired.documentBodyS3Key ?? "") ??
    panic("Reparsed snapshot absent");
  expect(decodeCollectionDocumentBody(repairedBytes).unwrap().text).toContain(
    "Corrected section extraction",
  );
  await f.ingest(
    f.input({
      post: "complete",
      ordinal: 3,
      text: "First section\nSecond section",
      part: { extent: "complete", legalSentence: null, keywords: [] },
    }),
  );
  expect(
    (await f.parts()).map(({ documentPart }) => documentPart?.extent),
  ).toContain("complete");
  expect(await f.rows()).toEqual([own]);
});

test("an existing external host wins while both attributed ECLIs remain explicit", async () => {
  const f = await fixture(12);
  const official = f.input({
    post: "official",
    ordinal: 1,
    text: "Authoritative host body",
    ecli: "ECLI:US:SCOTUS:2024:2017",
  });
  await f.ingest(official, "publisher");
  const host =
    (
      await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, f.publisher.id))
    ).at(0) ?? panic("Host absent");
  await f.ingest(
    f.input({
      post: "part",
      ordinal: 1,
      text: "Collection excerpt",
      ecli: "ECLI:US:SCOTUS:2024:2003",
    }),
  );
  expect(await f.rows()).toEqual([]);
  expect(
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, host.id)),
  ).toEqual([host]);
  expect((await f.parts()).at(0)?.matchEvidence).toEqual({
    status: "matched",
    basis: "court-docket-date",
    ecliDiscrepancy: {
      sourceValue: "ECLI:US:SCOTUS:2024:2003",
      hostValue: "ECLI:US:SCOTUS:2024:2017",
    },
  });
});

test("historical own ownership is parked without replacing its verified self-part", async () => {
  const f = await fixture(13);
  const item = f.input({
    post: "own",
    ordinal: 1,
    text: "Historical collection section",
  });
  await f.ingest(item);
  const own = await f.rows();
  const self = await f.parts();
  await f.ingest(
    f.input({ post: "official", ordinal: 1, text: "Authoritative decision" }),
    "publisher",
  );
  await f.ingest(item);
  expect(await f.rows()).toEqual(own);
  expect(await f.parts()).toEqual(self);
  const failures = await db
    .select()
    .from(caseLawIngestionFailureEvidence)
    .where(
      and(
        eq(caseLawIngestionFailureEvidence.sourceId, f.collection.id),
        eq(caseLawIngestionFailureEvidence.sourceDocumentId, "own"),
      ),
    );
  expect(failures).toHaveLength(1);
});

test("a failed new self-part upload cannot credit an own row as parsed", async () => {
  const f = await fixture(14);
  const failed: AttachToHeldDecisionOptions["rawPayloadWriter"] = () => {
    throw new TypeError("Fixture object store is unavailable");
  };
  const item = f.input({ post: "retry", ordinal: 1, text: "Retained section" });
  expect((await f.ingest(item, "collection", { writer: failed })).status).toBe(
    "retryable",
  );
  expect(await f.rows()).toEqual([]);
  expect(await f.parts()).toEqual([]);
  expect((await f.ingest(item)).status).toBe("complete");
  expect(await f.rows()).toHaveLength(1);
  expect(await f.parts()).toHaveLength(1);
});

test("concurrent sibling posts share one canonical row after both reserve absent owners", async () => {
  const f = await fixture(15);
  const ready = deferred();
  let arrivals = 0;
  const pauseAfterReservation = (post: string): ScopedDb => {
    let waited = false;
    return async (run) => {
      const result = await f.scopedDb(run);
      if (waited) {
        return result;
      }
      const claim = (
        await db
          .select({ id: caseLawDecisionSourceIdentities.decisionId })
          .from(caseLawDecisionSourceIdentities)
          .where(
            and(
              eq(caseLawDecisionSourceIdentities.sourceId, f.collection.id),
              eq(caseLawDecisionSourceIdentities.sourceDocumentId, post),
            ),
          )
          .limit(1)
      ).at(0);
      if (
        claim !== undefined &&
        (await db.$count(
          caseLawDecisions,
          eq(caseLawDecisions.sourceId, f.collection.id),
        )) === 0
      ) {
        waited = true;
        arrivals += 1;
        if (arrivals === 2) {
          ready.resolve(undefined);
        }
        await settledWithin(ready.promise, {
          description: "both provisional publisher reservations",
          timeoutMs: 30_000,
        });
      }
      return result;
    };
  };
  const results = await Promise.all([
    f.ingest(
      f.input({ post: "one", ordinal: 1, text: "First section" }),
      "collection",
      { scopedDb: pauseAfterReservation("one") },
    ),
    f.ingest(
      f.input({ post: "two", ordinal: 2, text: "Second section" }),
      "collection",
      { scopedDb: pauseAfterReservation("two") },
    ),
  ]);
  expect(arrivals).toBe(2);
  expect(results.map(({ status }) => status)).toEqual(["complete", "complete"]);
  const rows = await f.rows();
  expect(rows).toHaveLength(1);
  const host = rows.at(0) ?? panic("Canonical sibling host absent");
  expect(await f.parts()).toHaveLength(2);
  expect(
    (await f.parts()).every(({ hostDecisionId }) => hostDecisionId === host.id),
  ).toBe(true);
});

test("fresh ambiguity is durably parked without allocating an own row or snapshot", async () => {
  const f = await fixture(16);
  await f.ingest(
    f.input({ post: "official-one", ordinal: 1, text: "First held decision" }),
    "publisher",
  );
  await f.ingest(
    f.input({ post: "official-two", ordinal: 1, text: "Second held decision" }),
    "publisher",
  );
  expect(
    (
      await f.ingest(
        f.input({ post: "ambiguous", ordinal: 1, text: "Unresolved report" }),
      )
    ).status,
  ).toBe("complete");
  expect(await f.rows()).toEqual([]);
  expect(f.objects.size).toBe(0);
  const parked =
    (await f.parts()).at(0) ?? panic("Ambiguous post was not parked");
  expect(parked.hostDecisionId).toBeNull();
  expect(parked.matchEvidence).toEqual({
    status: "ambiguous",
    completeness: "complete",
  });
  expect(
    await db.$count(
      caseLawIngestionFailureEvidence,
      eq(caseLawIngestionFailureEvidence.sourceId, f.collection.id),
    ),
  ).toBe(1);
});

test("a textless re-observation cannot discard a retained collection document", async () => {
  const f = await fixture(17);
  await f.ingest(
    f.input({ post: "part", ordinal: 1, text: "Retained section" }),
  );
  const prior = await f.parts();
  const empty = {
    ...f.input({
      post: "part",
      ordinal: 1,
      text: "",
      part: { extent: "unclassified", legalSentence: null, keywords: [] },
    }),
    documentAst: EMPTY_AST,
    fulltext: "",
    rawHash: "empty-source-observation",
  };
  const outcome = await f.ingestOutcome(empty);
  if (outcome.isOk()) {
    panic("Textless replacement unexpectedly succeeded");
  }
  expect(outcome.error).toMatchObject({
    field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
  });
  expect(await f.parts()).toEqual(prior);
});

const pageOf = (item: RawIngestionResult, page: string) => ({
  ...item,
  sourceRaw: page,
  sourceRawContentType: "text/html",
  rawHash: page,
});

const textlessPage = (item: RawIngestionResult) =>
  pageOf(
    {
      ...item,
      metadata: {
        collectionFixture: {
          part: { extent: "unclassified", legalSentence: null, keywords: [] },
        },
      },
      documentAst: EMPTY_AST,
      fulltext: "",
    },
    "<h1>Heading</h1>",
  );

/** Leave a source's parts as they were stored before documents were kept. */
const dropStoredDocuments = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .update(caseLawHeldDecisionAttachments)
    .set({
      documentPart: null,
      documentBodyS3Key: null,
      documentBodySha256: null,
    })
    .where(eq(caseLawHeldDecisionAttachments.sourceId, sourceId));

test("a textless page cannot replace the page of a part stored without its document", async () => {
  const f = await fixture(31);
  await f.ingest(
    f.input({ post: "held", ordinal: 0, text: "The held decision" }),
    "publisher",
  );
  const item = pageOf(
    f.input({ post: "part", ordinal: 1, text: "Retained section" }),
    "<h1>Heading</h1><p>Retained section</p>",
  );
  await f.ingest(item);
  await dropStoredDocuments(f.collection.id);
  const prior = await f.parts();
  expect(prior).toHaveLength(1);
  expect(prior.at(0)?.sourceRawS3Key).not.toBeNull();
  const objectCount = f.objects.size;

  const outcome = await f.ingestOutcome(textlessPage(item));
  expect(outcome.isErr() && outcome.error).toMatchObject({
    field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
  });
  expect(await f.parts()).toEqual(prior);
  expect(f.objects.size).toBe(objectCount);

  // The same page read with its text still completes the part.
  expect((await f.ingest(item)).status).toBe("complete");
  const completed = (await f.parts()).at(0) ?? panic("Completed part absent");
  const body =
    f.objects.get(completed.documentBodyS3Key ?? "") ??
    panic("Completed part has no document");
  expect(decodeCollectionDocumentBody(body).unwrap().text).toContain(
    "Retained section",
  );
});

test.each([
  { index: 34, form: "with" },
  { index: 35, form: "without" },
] as const)(
  "a textless part stored $form its document stays unchanged on its own page and refuses another textless one",
  async ({ index, form }) => {
    const f = await fixture(index);
    await f.ingest(
      f.input({ post: "held", ordinal: 0, text: "The held decision" }),
      "publisher",
    );
    const item = textlessPage(f.input({ post: "part", ordinal: 1, text: "" }));
    await f.ingest(item);
    if (form === "without") {
      await dropStoredDocuments(f.collection.id);
    }
    const prior = await f.parts();
    expect(prior).toHaveLength(1);
    expect(prior.at(0)?.sourceRawS3Key).not.toBeNull();
    expect(prior.at(0)?.documentBodyS3Key === null).toBe(form === "without");
    const objectCount = f.objects.size;

    expect((await f.ingestOutcome(item)).unwrap()).toMatchObject({
      status: "complete",
      inserted: false,
    });
    expect(await f.parts()).toEqual(prior);

    const other = await f.ingestOutcome(
      pageOf(item, "<h1>Heading</h1><p></p>"),
    );
    expect(other.isErr() && other.error).toMatchObject({
      field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
    });
    expect(await f.parts()).toEqual(prior);
    expect(f.objects.size).toBe(objectCount);
  },
);

test("the page of a part stored with its text is refused when it reads without one", async () => {
  const f = await fixture(36);
  await f.ingest(
    f.input({ post: "held", ordinal: 0, text: "The held decision" }),
    "publisher",
  );
  const page = "<h1>Heading</h1><p>Retained section</p>";
  const item = pageOf(
    f.input({ post: "part", ordinal: 1, text: "Retained section" }),
    page,
  );
  await f.ingest(item);
  const prior = await f.parts();
  const outcome = await f.ingestOutcome(pageOf(textlessPage(item), page));
  expect(outcome.isErr() && outcome.error).toMatchObject({
    field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
  });
  expect(await f.parts()).toEqual(prior);
});

test.each([
  { index: 37, form: "with" },
  { index: 38, form: "without" },
] as const)(
  "an unchanged textless companion part stored $form its document moves to its new host",
  async ({ index, form }) => {
    const f = await fixture(index);
    const ecliOf = (n: number) => `ECLI:US:SCOTUS:2024:${String(index)}0${n}`;
    for (const n of [1, 2]) {
      await f.ingest(
        {
          ...f.input({
            post: `held-${n}`,
            ordinal: 0,
            text: `The held decision ${n}`,
            ecli: ecliOf(n),
          }),
          caseNumber: `24-${index}0${n}`,
        },
        "publisher",
      );
    }
    const hosts = await db
      .select({ id: caseLawDecisions.id, ecli: caseLawDecisions.ecli })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, f.publisher.id));
    const hostOf = (n: number) =>
      hosts.find(({ ecli }) => ecli === ecliOf(n))?.id ??
      panic("Host was not inserted");
    const { hostAdapterKeys, metadataKey, metadataSchema, documentPartSchema } =
      f.declaration;
    const attachment: HeldDecisionAttachment<string> = {
      hostAdapterKeys,
      metadataKey,
      metadataSchema,
      documentPartSchema,
      declaredIdentifierTypes: [],
      recordKind: "companion",
    };
    const itemOn = (n: number) =>
      textlessPage(
        f.input({ post: "part", ordinal: 1, text: "", ecli: ecliOf(n) }),
      );
    await f.ingest(itemOn(1), "collection", { attachment });
    if (form === "without") {
      await dropStoredDocuments(f.collection.id);
    }
    const prior = (await f.parts()).at(0) ?? panic("Attachment absent");
    expect(prior.hostDecisionId).toBe(hostOf(1));

    expect(
      (await f.ingest(itemOn(2), "collection", { attachment })).status,
    ).toBe("complete");
    const parts = await f.parts();
    expect(parts).toHaveLength(1);
    expect(parts.at(0)?.hostDecisionId).toBe(hostOf(2));
    expect(parts.at(0)?.sourceHash).toBe(prior.sourceHash);
  },
);

test.each([
  { index: 32, kind: "decision copy" },
  { index: 33, kind: "companion" },
] as const)(
  "a $kind source that keeps no document parts still replaces its page with a textless one",
  async ({ index, kind }) => {
    const f = await fixture(index);
    const ecli = `ECLI:US:SCOTUS:2024:30${String(index)}`;
    await f.ingest(
      f.input({ post: "held", ordinal: 0, text: "The held decision", ecli }),
      "publisher",
    );
    const { hostAdapterKeys, metadataKey, metadataSchema } = f.declaration;
    const shared = {
      hostAdapterKeys,
      metadataKey,
      metadataSchema,
      declaredIdentifierTypes: [],
    };
    const attachment: HeldDecisionAttachment<string> =
      kind === "companion"
        ? { ...shared, recordKind: "companion" }
        : { ...shared, docketHeldUnderOtherDate: "park-for-review" };
    const item = pageOf(
      f.input({ post: "part", ordinal: 1, text: "Attached text", ecli }),
      "<h1>Heading</h1><p>Attached text</p>",
    );
    await f.ingest(item, "collection", { attachment });
    const prior = (await f.parts()).at(0) ?? panic("Attachment absent");
    expect(prior.documentBodyS3Key).toBeNull();
    expect(prior.sourceRawS3Key).not.toBeNull();
    const textless = textlessPage(item);
    expect(
      (await f.ingest(textless, "collection", { attachment })).status,
    ).toBe("complete");
    const after = (await f.parts()).at(0) ?? panic("Attachment absent");
    expect(after.sourceHash).toBe(textless.rawHash);
    expect(after.sourceRawS3Key).not.toBe(prior.sourceRawS3Key);
  },
);

test("approved aliases route repeated parts but changed identity preserves the historical binding", async () => {
  const f = await fixture(18);
  const input = f.input({
    post: "legacy-part",
    ordinal: 1,
    text: "Historical section",
  });
  await f.ingest(input);
  const original = (await f.rows()).at(0) ?? panic("Historical owner absent");
  const canonicalId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    ...original,
    id: canonicalId,
    slug: `fixture-canonical-${canonicalId}`,
    sourceDocumentId: "canonical-report",
  });
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: original.id,
    canonicalDecisionId: canonicalId,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  await f.ingest(input);
  // Identical replay retains the original immutable snapshot owner; the approved alias resolves it.
  expect((await f.parts()).at(0)?.hostDecisionId).toBe(original.id);
  const parts = await f.parts();
  const canonical = await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, canonicalId));
  await f.ingest({
    ...input,
    caseNumber: "24-999",
    decisionDate: "2025-01-01",
    rawHash: "conflicting-replay",
  });
  expect(await f.parts()).toEqual(parts);
  expect(
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, canonicalId)),
  ).toEqual(canonical);
  expect(await f.rows()).toHaveLength(2);
});

const HOST_IDENTIFIERS = {
  room: "room",
  withheldSource: "withheld-source",
  atCap: "at-cap",
} as const;

/**
 * Preview a part's identifiers on its host, then write the part through the
 * pipeline: the identifiers the write adds to the host, and the preview.
 */
const previewThenWrite = async (
  index: number,
  host: (typeof HOST_IDENTIFIERS)[keyof typeof HOST_IDENTIFIERS],
) => {
  const f = await fixture(index);
  await f.ingest(
    f.input({ post: "held", ordinal: 0, text: "The held decision" }),
    "publisher",
  );
  const hostId =
    (
      await db
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, f.publisher.id))
    ).at(0)?.id ?? panic("Held decision was not inserted");
  switch (host) {
    case HOST_IDENTIFIERS.room:
      break;
    case HOST_IDENTIFIERS.withheldSource:
      await db
        .update(caseLawSources)
        .set({ descriptor: WITHHELD_DESCRIPTOR })
        .where(eq(caseLawSources.id, f.collection.id));
      break;
    case HOST_IDENTIFIERS.atCap:
      await db.insert(caseLawDecisionIdentifiers).values(
        Array.from(
          { length: DECISION_IDENTIFIER_STORED_MAX_COUNT },
          (_, n) => ({
            decisionId: hostId,
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            value: `held-${String(n)}`,
            normalizedValue: `held-${String(n)}`,
          }),
        ),
      );
      break;
    default:
      host satisfies never;
      return panic("Unhandled host identifier case");
  }
  const item = {
    ...f.input({ post: "part", ordinal: 1, text: "A collected section" }),
    identifiers: [
      {
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: `${String(index)} U.S. 101`,
      },
    ],
  } satisfies RawIngestionResult;
  const hostKeys = async () =>
    (
      await db
        .select({
          key: sql<string>`${caseLawDecisionIdentifiers.type} || ':' || ${caseLawDecisionIdentifiers.normalizedValue}`,
        })
        .from(caseLawDecisionIdentifiers)
        .where(eq(caseLawDecisionIdentifiers.decisionId, hostId))
    ).map(({ key }) => key);
  const before = await hostKeys();
  const observation = observeDecision({
    sourceId: f.collection.id,
    input: plainTextIngestionResult(item),
    heldDecisionAttachment: f.declaration,
  }).unwrap();
  const preview = await previewHostIdentifierChange(f.scopedDb, {
    declaration: f.declaration,
    observed: observation.observed,
    sourceId: f.collection.id,
    hostId,
  });
  const written = await f.ingestOutcome(item);
  const added = (await hostKeys()).filter((key) => !before.includes(key));
  return { preview, written, added };
};

const previewKeys = (
  preview: Awaited<ReturnType<typeof previewThenWrite>>["preview"],
) =>
  preview.type === "admitted"
    ? preview.added.map(
        ({ type, normalizedValue }) => `${type}:${normalizedValue}`,
      )
    : panic(`Preview refused: ${preview.type}`);

test("the identifier preview answers what the attach write declares on its host", async () => {
  const room = await previewThenWrite(19, HOST_IDENTIFIERS.room);
  expect(room.written.isOk()).toBe(true);
  expect(room.added).not.toEqual([]);
  expect(previewKeys(room.preview).toSorted()).toEqual(room.added.toSorted());

  const withheld = await previewThenWrite(20, HOST_IDENTIFIERS.withheldSource);
  expect(withheld.written.isOk()).toBe(true);
  expect(withheld.preview).toEqual({
    type: "admitted",
    admitted: [],
    added: [],
  });
  expect(withheld.added).toEqual([]);

  const atCap = await previewThenWrite(21, HOST_IDENTIFIERS.atCap);
  expect(atCap.preview).toEqual({ type: "too-many-identifiers" });
  expect(atCap.written.isErr()).toBe(true);
  expect(atCap.added).toEqual([]);
});

test("a parked record whose target holds other bytes is retried rather than marked unchanged", async () => {
  const f = await fixture(39);
  const fake = startFakeS3();
  const warned: unknown[] = [];
  const warnSpy = spyOn(logger, "warn").mockImplementation(
    (event, attributes) => {
      warned.push({ event, ...attributes });
    },
  );
  try {
    // A held decision on another date parks the collection record for review.
    await f.ingest(
      {
        ...f.input({ post: "other-date", ordinal: 0, text: "Other date" }),
        decisionDate: "2024-02-02",
      },
      "publisher",
    );
    const page = "<h1>Section</h1><p>Parked section</p>";
    const item = pageOf(
      f.input({ post: "parked-part", ordinal: 1, text: "Parked section" }),
      page,
    );
    expect(
      (
        await f.ingest(item, "collection", {
          writer: writeOwnedRawPayload,
        })
      ).status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const parked = (await f.parts()).at(0) ?? panic("Parked row absent");
    expect(parked.hostDecisionId).toBeNull();
    expect(parked.sourceRawS3Key).toBeNull();

    // The matching host arrives, while different bytes stand at its target key.
    await f.ingest(
      f.input({ post: "matching-host", ordinal: 0, text: "Matching host" }),
      "publisher",
    );
    const hostId =
      (
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, f.publisher.id),
              eq(caseLawDecisions.sourceDocumentId, "matching-host"),
            ),
          )
      ).at(0)?.id ?? panic("Matching host absent");
    const targetKey = rawSourcePayloadKey({
      owner: {
        family: RAW_SOURCE_FAMILY.CASE_LAW,
        sourceId: f.publisher.id,
        documentId: hostId,
      },
      data: page,
    });
    const standing = "different standing bytes";
    fake.put(envBase.S3_BUCKET, targetKey, standing, "text/html");

    const retry = await f.ingest(item, "collection", {
      writer: writeOwnedRawPayload,
    });
    expect(retry).toEqual({
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      inserted: false,
      reason: PROCESS_DECISION_RETRY_REASON.SOURCE_RAW_WRITE,
    });
    const after = (await f.parts()).at(0) ?? panic("Parked row vanished");
    expect(after.hostDecisionId).toBeNull();
    expect(after.sourceRawS3Key).toBeNull();
    expect(
      new TextDecoder().decode(
        fake.objects.get(`${envBase.S3_BUCKET}/${targetKey}`)?.bytes,
      ),
    ).toBe(standing);
    expect(warned).toContainEqual(
      expect.objectContaining({
        event: "case_law.ingestion.source_raw_target_mismatch",
        key: targetKey,
        storedKey: null,
      }),
    );
  } finally {
    warnSpy.mockRestore();
    fake.stop();
  }
});

test("a companion moving hosts that meets other bytes at its new target stays unchanged on its previous host", async () => {
  const f = await fixture(40);
  const fake = startFakeS3();
  const warned: unknown[] = [];
  const warnSpy = spyOn(logger, "warn").mockImplementation(
    (event, attributes) => {
      warned.push({ event, ...attributes });
    },
  );
  try {
    const ecliOf = (n: number) => `ECLI:US:SCOTUS:2024:400${n}`;
    for (const n of [1, 2]) {
      await f.ingest(
        {
          ...f.input({
            post: `held-${n}`,
            ordinal: 0,
            text: `Held ${n}`,
            ecli: ecliOf(n),
          }),
          caseNumber: `24-400${n}`,
        },
        "publisher",
      );
    }
    const hosts = await db
      .select({ id: caseLawDecisions.id, ecli: caseLawDecisions.ecli })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, f.publisher.id));
    const hostOf = (n: number) =>
      hosts.find(({ ecli }) => ecli === ecliOf(n))?.id ??
      panic("Host was not inserted");
    const { hostAdapterKeys, metadataKey, metadataSchema } = f.declaration;
    const attachment: HeldDecisionAttachment<string> = {
      hostAdapterKeys,
      metadataKey,
      metadataSchema,
      declaredIdentifierTypes: [],
      recordKind: "companion",
    };
    const page = "<h1>Companion</h1><p>Retained companion text</p>";
    const itemOn = (n: number) =>
      pageOf(
        f.input({
          post: "companion-part",
          ordinal: 1,
          text: "Retained companion text",
          ecli: ecliOf(n),
        }),
        page,
      );
    expect(
      (
        await f.ingest(itemOn(1), "collection", {
          attachment,
          writer: writeOwnedRawPayload,
        })
      ).status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const prior = (await f.parts()).at(0) ?? panic("Attachment absent");
    expect(prior.hostDecisionId).toBe(hostOf(1));
    expect(prior.sourceRawS3Key).not.toBeNull();

    const targetKey = rawSourcePayloadKey({
      owner: {
        family: RAW_SOURCE_FAMILY.CASE_LAW,
        sourceId: f.publisher.id,
        documentId: hostOf(2),
      },
      data: page,
    });
    const standing = "different standing companion bytes";
    fake.put(envBase.S3_BUCKET, targetKey, standing, "text/html");

    const observation = observeDecision({
      sourceId: f.collection.id,
      input: plainTextIngestionResult(itemOn(2)),
      heldDecisionAttachment: attachment,
    }).unwrap();
    const moved = (
      await attachToHeldDecision({
        declaration: attachment,
        observation,
        sourceId: f.collection.id,
        scopedDb: f.scopedDb,
        observedAt: new Date(Date.UTC(2026, 10, 19, 10, 5, 0)),
        observationOrder: 100n,
        rawWindow: openRawSourceWriteWindow(),
        rawPayloadWriter: writeOwnedRawPayload,
      })
    ).unwrap();
    expect(moved).toMatchObject({
      type: "settled",
      step: { status: PROCESS_DECISION_STATUS.COMPLETE, inserted: false },
      disposition: { type: "unchanged", hostDecisionId: hostOf(1) },
    });
    const after = (await f.parts()).at(0) ?? panic("Attachment vanished");
    expect(after.hostDecisionId).toBe(hostOf(1));
    expect(after.sourceRawS3Key).toBe(prior.sourceRawS3Key);
    expect(warned).toContainEqual(
      expect.objectContaining({
        event: "case_law.ingestion.source_raw_target_mismatch",
        key: targetKey,
        storedKey: prior.sourceRawS3Key,
      }),
    );
  } finally {
    warnSpy.mockRestore();
    fake.stop();
  }
});
