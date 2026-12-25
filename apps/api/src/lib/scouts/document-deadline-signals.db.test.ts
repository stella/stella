import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { SUGGESTION_KIND } from "@stll/api-contract/signals";
import { dbClock } from "@stll/test-kit/db";

import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  extractedContent,
  SCOUT_RUN_STATUS,
  scoutRuns,
  signals,
  workspaceMembers,
} from "@/api/db/schema";
import acceptSignal from "@/api/handlers/signals/acceptances/create";
import listSignals from "@/api/handlers/signals/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { DOCUMENT_OCR_PROCESSOR_VERSION } from "@/api/lib/document-processing-contract";
import { runDocumentDeadlineScout } from "@/api/lib/scouts/document-deadlines";
import * as modelTransport from "@/api/lib/tanstack-ai-generate";
import { rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// timeout: the first suite initializes the shared schema.
setDefaultTimeout(120_000);

const DUE_DATE = "2099-01-15";
const QUOTE = `shall return the workshop keys by ${DUE_DATE}`;
const TEXT = `When the lease ends, the tenant ${QUOTE}. ${"The rent includes water and heating. ".repeat(10)}`;
const TITLE = `Return the workshop keys due ${DUE_DATE}`;
const SOURCE_SHA256 = "c".repeat(64);

const listedSignals = v.object({
  items: v.array(
    v.object({ id: v.string(), title: v.string(), status: v.string() }),
  ),
});

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
let actors: Awaited<ReturnType<typeof rlsActors>>;
let seededExtraction: (typeof extractedContent.$inferSelect)[] = [];

beforeAll(async () => {
  fixture = await getRlsFixture();
  actors = await rlsActors(fixture);
  seededExtraction = await fixture.testDb
    .delete(extractedContent)
    .where(eq(extractedContent.entityId, fixture.ids.entityA1))
    .returning();
});

const clear = async () => {
  const { ids, testDb } = fixture;
  await testDb.delete(signals).where(eq(signals.organizationId, ids.orgA));
  await testDb.delete(scoutRuns).where(eq(scoutRuns.organizationId, ids.orgA));
  await testDb
    .delete(extractedContent)
    .where(eq(extractedContent.entityId, ids.entityA1));
  await testDb
    .delete(documentProcessingRuns)
    .where(eq(documentProcessingRuns.entityId, ids.entityA1));
};

beforeEach(clear);

afterAll(async () => {
  await clear();
  if (seededExtraction.length > 0) {
    await fixture.testDb.insert(extractedContent).values(seededExtraction);
  }
  await releaseRlsFixture();
});

/** A processed document of the first matter whose deadlines are not read yet. */
const processedDocument = async (
  requestedBy: SafeId<"user"> = fixture.ids.userA1,
) => {
  const { ids, testDb } = fixture;
  const runId = createSafeId<"documentProcessingRun">();
  await testDb.insert(documentProcessingRuns).values({
    id: runId,
    entityId: ids.entityA1,
    entityVersionId: ids.entityVersionA1,
    fieldId: ids.fileFieldA1,
    kind: "ocr",
    organizationId: ids.orgA,
    processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
    requestedBy,
    requestSource: "upload",
    sourceFileId: ids.fileObjectA1,
    sourceSha256Hex: SOURCE_SHA256,
    workspaceId: ids.wsA1,
    status: "succeeded",
    finishedAt: dbClock.now(),
    deadlineScoutStatus: "pending",
  });
  const { ciphertext, iv } = await encryptContent(ids.orgA, TEXT);
  await testDb.insert(extractedContent).values({
    charCount: TEXT.length,
    ciphertext,
    entityId: ids.entityA1,
    extractedAt: dbClock.now(),
    iv,
    ocrPayloadCiphertext: Buffer.from("synthetic-ocr-payload"),
    ocrPayloadIv: Buffer.from("synthetic-ocr-iv"),
    ocrProcessorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
    ocrRunId: runId,
    organizationId: ids.orgA,
    sourceEntityVersionId: ids.entityVersionA1,
    sourceFieldId: ids.fileFieldA1,
    sourceFileId: ids.fileObjectA1,
    sourceSha256Hex: SOURCE_SHA256,
    workspaceId: ids.wsA1,
  });
  return runId;
};

type SearchOptions = {
  runId: SafeId<"documentProcessingRun">;
  /** What another writer commits while the model answers. */
  meanwhile?: () => Promise<unknown>;
};

/** Search the document; the model names its one deadline. */
const search = async ({ runId, meanwhile }: SearchOptions) => {
  const { testDb } = fixture;
  const model = spyOn(
    modelTransport,
    "generateTanStackObjectForTask",
  ).mockImplementation(
    asTestRaw<typeof modelTransport.generateTanStackObjectForTask>(async () => {
      await meanwhile?.();
      return {
        deadlines: [
          {
            confidence: 0.99,
            dueDate: DUE_DATE,
            label: "Return the workshop keys",
            quote: QUOTE,
          },
        ],
      };
    }),
  );
  try {
    return await Result.tryPromise(
      async () =>
        await runDocumentDeadlineScout({
          db: asTestRaw<typeof rootDb>(testDb),
          database: applicationRoleDatabase(testDb),
          sourceRunId: runId,
          admit: async ({ run }) =>
            await Result.tryPromise({
              try: async () =>
                await run(new AbortController().signal, {
                  reservePeriod: async () =>
                    await Promise.resolve(Result.ok(undefined)),
                }),
              catch: (cause: unknown) => cause,
            }),
        }),
    );
  } finally {
    model.mockRestore();
  }
};

const settledAs = async (runId: SafeId<"documentProcessingRun">) => {
  const [row] = await fixture.testDb
    .select({
      errorCode: documentProcessingRuns.deadlineScoutErrorCode,
      status: documentProcessingRuns.deadlineScoutStatus,
    })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.id, runId));
  return row;
};

/** What the census of scout runs says about the searches of this test. */
const recordedRuns = async () =>
  await fixture.testDb
    .select({
      emittedCount: scoutRuns.emittedCount,
      error: scoutRuns.error,
      status: scoutRuns.status,
    })
    .from(scoutRuns)
    .where(eq(scoutRuns.organizationId, fixture.ids.orgA));

const refusedAs = (error: string) => [
  { emittedCount: 0, error, status: SCOUT_RUN_STATUS.FAILED },
];

const inbox = async (by: "lawyer" | "owner" | "stranger" = "owner") => {
  const { items } = await shownBy(
    listSignals,
    listedSignals,
    actors.request(listSignals, {
      by,
      method: "GET",
      route: "/v1/signals",
      query: {},
    }),
  );
  return items.map(({ title, status }) => ({ title, status }));
};

const FOUND = [{ title: TITLE, status: "new" }];

describe("a deadline stated in a processed document", () => {
  test("is an open signal in the Inbox of the matter's members", async () => {
    const runId = await processedDocument();
    expect((await search({ runId })).isOk()).toBe(true);

    expect(await settledAs(runId)).toEqual({
      errorCode: null,
      status: "succeeded",
    });
    expect(await recordedRuns()).toEqual([
      { emittedCount: 1, error: null, status: SCOUT_RUN_STATUS.SUCCEEDED },
    ]);
    expect(await inbox()).toEqual(FOUND);
    expect(await inbox("lawyer")).toEqual(FOUND);
    expect(await inbox("stranger")).toEqual([]);
  });

  test("becomes a deadline when its suggestion is accepted", async () => {
    const runId = await processedDocument();
    await search({ runId });
    const [found] = await fixture.testDb
      .select({ id: signals.id })
      .from(signals)
      .where(eq(signals.organizationId, fixture.ids.orgA));
    const { status } = await shownBy(
      acceptSignal,
      v.object({ status: v.string() }),
      actors.request(acceptSignal, {
        by: "owner",
        method: "POST",
        route: "/v1/signals/:signalId/acceptances",
        params: { signalId: found?.id ?? panic("The search stored a signal") },
        body: v.parse(acceptSignal.config.body, {
          suggestionKind: SUGGESTION_KIND.CREATE_DEADLINE,
        }),
      }),
    );
    expect(status).toBe("accepted");
    expect(await inbox()).toEqual([]);
  });

  test("is shown once when the same document is searched again", async () => {
    const runId = await processedDocument();
    await search({ runId });
    await fixture.testDb
      .update(documentProcessingRuns)
      .set({ deadlineScoutStatus: "pending" })
      .where(eq(documentProcessingRuns.id, runId));
    await search({ runId });
    expect(await settledAs(runId)).toMatchObject({ status: "succeeded" });
    expect(await inbox()).toEqual(FOUND);
  });

  test("is not shown when the member lost the matter meanwhile", async () => {
    const { ids, testDb } = fixture;
    const assignment = {
      id: createSafeId<"workspaceMember">(),
      workspaceId: ids.wsA1,
      userId: ids.userAdmin,
    };
    await testDb.insert(workspaceMembers).values(assignment);
    const runId = await processedDocument(assignment.userId);
    await search({
      runId,
      meanwhile: async () =>
        await testDb
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.id, assignment.id)),
    });
    expect(await settledAs(runId)).toEqual({
      errorCode: "not_permitted",
      status: "cancelled",
    });
    expect(await recordedRuns()).toEqual(refusedAs("not_permitted"));
    expect(await inbox()).toEqual([]);
  });

  test("is not shown when the document changed meanwhile", async () => {
    const { ids, testDb } = fixture;
    const runId = await processedDocument();
    await search({
      runId,
      meanwhile: async () =>
        await testDb
          .update(extractedContent)
          .set({ sourceSha256Hex: "d".repeat(64) })
          .where(eq(extractedContent.entityId, ids.entityA1)),
    });
    expect(await settledAs(runId)).toEqual({
      errorCode: "source_superseded",
      status: "cancelled",
    });
    expect(await recordedRuns()).toEqual(refusedAs("source_superseded"));
    expect(await inbox()).toEqual([]);
  });

  test("a search whose claim was taken over fails and leaves the claim alone", async () => {
    const { testDb } = fixture;
    const runId = await processedDocument();
    const outcome = await search({
      runId,
      meanwhile: async () =>
        await testDb
          .update(documentProcessingRuns)
          .set({ deadlineScoutClaimedAt: sql`now() + interval '1 second'` })
          .where(eq(documentProcessingRuns.id, runId)),
    });
    expect(outcome).toMatchObject({
      error: { cause: { code: "claim_lost" } },
    });
    expect(await settledAs(runId)).toEqual({
      errorCode: null,
      status: "running",
    });
    expect(await recordedRuns()).toEqual(refusedAs("claim_lost"));
    expect(await inbox()).toEqual([]);
  });
});
