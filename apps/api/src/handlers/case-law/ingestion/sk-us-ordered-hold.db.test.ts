import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { orderedDocumentHoldState } from "@stll/case-law-ingestion-core/ordered-document-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { createSafeId } from "@/api/lib/branded-types";
import {
  READ_OUTCOME_METADATA_KEY,
  UNAVAILABLE_CYCLES_BEFORE_MARKING,
} from "@/api/lib/errors/read-outcome";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { isRecord } from "@/api/lib/type-guards";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

registerSharedPublisherGate();

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fakeS3: FakeS3;

const testFetchState = createTestFetch();
const date = new Date("2026-08-11T09:30:00Z");
const fixtureRow = (index: number) => ({
  documentId: `7964d54e-6708-48e9-92cc-5cc40000000${index}`,
  mkRSAPNumberOfFile: `III. ÚS ${index + 1}/2026`,
  mkDateOfDecision: "08/10/2026 00:00:00",
});
const prefix = fixtureRow(0);
const held = fixtureRow(1);
const suffix = fixtureRow(2);
const rows = [prefix, held, suffix];

// timeout: Applies PGlite migrations and starts the isolated storage fixture.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = createIngestionRoleScopedDb(db);
  fakeS3 = startFakeS3();
}, 120_000);

afterEach(() => {
  testFetchState.restore();
  setSystemTime();
});

afterAll(async () => {
  fakeS3.stop();
  await client.close();
});

// timeout: The real ingestion pipeline settles a held row over several leased cycles.
test.each(["served", "refused"] as const)(
  "SK ÚS holds its ordered cursor with a %s canary",
  async (canary) => {
    setSystemTime(date);
    await db
      .update(caseLawSources)
      .set({ adapterKey: sql`'retired-' || ${caseLawSources.id}` })
      .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.SK_US));
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.SK_US,
      name: "SK ÚS ordered hold fixture",
      syncCursor: "2026:0",
    });
    const run = async () => {
      const sourceLease =
        (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
        panic("Expected the fixture source lease");
      try {
        return await runIngestionPipeline({
          publisherGate: getPublisherRequestGate(),
          checkPublisherProceedings: undefined,
          source: sourceLease.source,
          sourceLease,
          scopedDb,
          maxPages: 1,
          corpus: {
            mode: "off",
            transfer: {
              layout: "packs",
              writeObjects: refuseObjectWrites,
              putPacks: async () => await Promise.resolve(Result.ok(undefined)),
            },
          },
        });
      } finally {
        await sourceLease.release();
      }
    };
    const stored = async (id: string) =>
      (
        await db
          .select()
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              eq(caseLawDecisions.sourceDocumentId, id),
            ),
          )
      ).at(0);
    const source = async () =>
      (
        await db
          .select()
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
      ).at(0);
    const fixture = async (name: string) =>
      Bun.gunzipSync(
        await Bun.file(
          new URL(`adapters/__fixtures__/${name}`, import.meta.url),
        ).bytes(),
      );
    const [content, pdf] = await Promise.all([
      fixture("sk-us-content.json.gz"),
      fixture("sk-us-decision.pdf.gz"),
    ]);
    const starts: number[] = [];
    const documents: string[] = [];
    let recover = false;
    testFetchState.set(
      asFetchMock(async (input, init) => {
        const path = new URL(
          input instanceof Request ? input.url : String(input),
        ).pathname;
        if (path === "/o/v1/codelist/decision") {
          return Response.json({ codelist: {} });
        }
        if (path === "/o/v1/dms/content") {
          const payload: unknown = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          );
          const id = isRecord(payload) ? payload["documentId"] : undefined;
          if (typeof id !== "string") {
            panic("Expected an SK ÚS document request");
          }
          const previouslyRead = documents.includes(id);
          documents.push(id);
          if (
            id === prefix.documentId &&
            previouslyRead &&
            canary === "refused"
          ) {
            return new Response(null, {
              headers: { "cf-mitigated": "challenge" },
            });
          }
          if (id === held.documentId && !recover) {
            return new Response(
              "<html><body>Scheduled maintenance</body></html>",
            );
          }
          return new Response(content, {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (path === "/o/v1/dms/search") {
          const payload: unknown = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          );
          if (!isRecord(payload)) {
            panic("Expected an SK ÚS listing request");
          }
          const { docType, start, searchFilter } = payload;
          if (typeof start !== "number") {
            panic("Expected an SK ÚS request with a listing offset");
          }
          const fields =
            isRecord(searchFilter) &&
            Array.isArray(searchFilter["filterNameValue"])
              ? searchFilter["filterNameValue"].filter(isRecord)
              : [];
          if (
            docType !== "USSR_DECISION_MK" ||
            fields.some(
              (field) => field["fieldName"] === "mkRSAPNumberOfFileNorm",
            )
          ) {
            return Response.json({ documents: [], numFound: 0 });
          }
          starts.push(start);
          return Response.json({
            documents: rows.slice(start),
            numFound: rows.length,
          });
        }
        if (path.startsWith("/docDownload/")) {
          return new Response(pdf, {
            headers: { "Content-Type": "application/pdf" },
          });
        }
        return panic(`Unexpected SK ÚS fixture request ${path}`);
      }),
    );
    await withPublisherGateFixture(
      { redis: () => ({ send: () => 0 }), sleep: async () => undefined },
      async () => {
        for (
          let attempt = 1;
          attempt < UNAVAILABLE_CYCLES_BEFORE_MARKING;
          attempt++
        ) {
          expect(await run()).toMatchObject({
            outcome: "failed",
            stopKind: "source_unreachable",
            nextCursor: "2026:1",
          });
          expect((await source())?.syncCursor).toBe("2026:1");
          expect(
            orderedDocumentHoldState((await source())?.config ?? {}),
          ).toMatchObject({
            documentId: held.documentId,
            marker: { consecutiveCycles: attempt },
          });
        }
        expect((await stored(prefix.documentId))?.fulltext).toBeTruthy();
        expect(await stored(held.documentId)).toBeUndefined();
        expect(documents).toEqual([
          prefix.documentId,
          ...Array.from(
            { length: UNAVAILABLE_CYCLES_BEFORE_MARKING - 1 },
            () => held.documentId,
          ),
        ]);
        const threshold = await run();
        expect(documents.slice(-2)).toEqual([
          held.documentId,
          prefix.documentId,
        ]);
        expect(await stored(suffix.documentId)).toBeUndefined();
        expect(starts).toEqual([
          0,
          ...Array.from(
            { length: UNAVAILABLE_CYCLES_BEFORE_MARKING - 1 },
            () => 1,
          ),
        ]);
        if (canary === "served") {
          expect(threshold).toMatchObject({
            outcome: "completed",
            nextCursor: "2026:2",
            escalatedListingStopKind: "source_unreachable",
          });
          expect(await stored(held.documentId)).toMatchObject({
            fulltext: null,
            metadata: {
              _stellaPartialObservation: { isListingOnly: true },
              [READ_OUTCOME_METADATA_KEY]: { type: "document-held" },
            },
          });
        } else {
          expect(threshold).toMatchObject({
            outcome: "failed",
            stopKind: "publisher_refusal",
            nextCursor: "2026:1",
          });
          expect(await stored(held.documentId)).toBeUndefined();
          expect(
            orderedDocumentHoldState((await source())?.config ?? {}),
          ).toMatchObject({
            documentId: held.documentId,
            canaryAttempted: true,
          });
          setSystemTime(new Date(date.getTime() + 2 * 24 * 60 * 60 * 1000));
          recover = true;
        }
        expect(await run()).toMatchObject({
          outcome: "completed",
          nextCursor: "2026:3",
        });
        expect(starts.at(-1)).toBe(canary === "served" ? 2 : 1);
        expect((await stored(suffix.documentId))?.fulltext).toBeTruthy();
        expect(
          orderedDocumentHoldState((await source())?.config ?? {}),
        ).toBeUndefined();
      },
    );
  },
  120_000,
);
