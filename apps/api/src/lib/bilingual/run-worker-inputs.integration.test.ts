/**
 * A bilingual run reads the document it fills under its requester's current
 * access, so nothing from a matter the requester can no longer open reaches
 * the model. Driven against a real (PGlite) database and an in-process object
 * store; the model and the version write are fakes.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";

import { member } from "@/api/db/auth-schema";
import {
  bilingualTranslationRows,
  bilingualTranslationRuns,
  workspaceMembers,
} from "@/api/db/schema";
import {
  DD_REPORT_KEY,
  getBuiltinReportTemplate,
  initBuiltinReportTemplates,
} from "@/api/handlers/reports/builtin-templates";
import { SHAREPOINT_LINKED_WRITE_GATE } from "@/api/handlers/sharepoint/sync/agent-write";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import * as bilingualAI from "@/api/lib/bilingual/ai";
import { processBilingualRun } from "@/api/lib/bilingual/run-queue";
import { createSafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import { authorizeBufferWrite } from "@/api/lib/entities/buffer-write-authority";
import * as versionWriter from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { createFileKey } from "@/api/lib/files/utils";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedBilingualTranslationRunId } from "@/api/lib/safe-id-boundaries";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

setDefaultTimeout(120_000);

const BUCKET = process.env["S3_BUCKET"] ?? "stella";

await initBuiltinReportTemplates();
const { testDb, ids } = await getRlsFixture();
const database = applicationRoleDatabase(testDb);
const fakeS3 = startFakeS3();

const originalOrganizationMember = (
  await testDb
    .select()
    .from(member)
    .where(eq(member.id, ids.memberA1org))
    .limit(1)
).at(0);
// Leaving the organization also ends every matter membership in it, so the
// restore covers all of them, not only the one a test removes directly.
const originalMatterMembers = await testDb.query.workspaceMembers.findMany({
  where: {
    userId: { eq: ids.userA1 },
    workspaceId: { in: [ids.wsA1, ids.wsA2] },
  },
});
const sourceDocument = getBuiltinReportTemplate(DD_REPORT_KEY);
if (
  !originalOrganizationMember ||
  originalMatterMembers.length === 0 ||
  sourceDocument?.kind !== "docx"
) {
  panic("Bilingual run fixture is incomplete");
}
const sourceKey = createFileKey({
  organizationId: ids.orgA,
  workspaceId: ids.wsA1,
  fileId: ids.fileObjectA1,
  mimeType: DOCX_MIME_TYPE,
});
const sourceBytes = new Uint8Array(await sourceDocument.loadBuffer()).buffer;
const reviewer = await FolioDocxReviewer.fromBuffer(sourceBytes);
const sourceBlock =
  reviewer.snapshot().blocks.find(isFolioAIContentBlock) ??
  panic("Expected a text block");

fakeS3.put(BUCKET, sourceKey, new Uint8Array(sourceBytes), DOCX_MIME_TYPE);

const runId = createSafeId<"bilingualTranslationRun">();
const retryId = createSafeId<"bilingualTranslationRun">();
const actorFor = (id: typeof runId) =>
  createRootRunActor(
    {
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      runId: id,
    },
    brandPersistedBilingualTranslationRunId,
    database,
  );
const actor = actorFor(runId);
const outputVersionId = createSafeId<"entityVersion">();

let settingsSpy: Mock<typeof aiConfigLoader.loadOrgAISettings>;
let translateSpy: Mock<typeof bilingualAI.translateBatch>;
let writeSpy: Mock<typeof versionWriter.createEntityVersionFromBuffer>;

const readRun = async (id = runId) =>
  (
    await testDb
      .select()
      .from(bilingualTranslationRuns)
      .where(eq(bilingualTranslationRuns.id, id))
      .limit(1)
  ).at(0);

const sourceReads = () =>
  fakeS3.requests.filter(
    (request) => request.method === "GET" && request.key === sourceKey,
  );

// Set by a test that changes the requester's role after model dispatch.
let downgradeBeforePublication = false;

beforeEach(async () => {
  downgradeBeforePublication = false;
  settingsSpy = spyOn(aiConfigLoader, "loadOrgAISettings");
  translateSpy = spyOn(bilingualAI, "translateBatch");
  writeSpy = spyOn(versionWriter, "createEntityVersionFromBuffer");

  settingsSpy.mockReset();
  translateSpy.mockReset();
  writeSpy.mockReset();
  settingsSpy.mockImplementation(async () =>
    Result.ok({
      orgAIConfig: null,
      promptCachingEnabled: false,
      managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    }),
  );
  translateSpy.mockImplementation(
    async ({ batch }) =>
      new Map(batch.map((row) => [row.ordinal, `[target] ${row.sourceText}`])),
  );
  writeSpy.mockImplementation(async (input) => {
    const fieldId = createSafeId<"field">();
    if (downgradeBeforePublication) {
      await testDb
        .update(member)
        .set({ role: "external" })
        .where(eq(member.id, ids.memberA1org));
    }
    const callback = await input.safeDb(async (tx) => {
      // The real writer runs this first, before its document and matter locks.
      await authorizeBufferWrite(input.authority, tx, "no key update");
      await input.afterWrite?.(tx, {
        status: "ok",
        entityVersionId: outputVersionId,
        fieldId,
        filePropertyId: createSafeId<"property">(),
        fileName: input.fileName,
        versionNumber: 2,
      });
    });
    if (Result.isError(callback)) {
      throw callback.error;
    }
    return Result.ok({
      entityId: input.entityId,
      entityVersionId: outputVersionId,
      fieldId,
      fileName: input.fileName,
      versionNumber: 2,
    });
  });
  fakeS3.requests.length = 0;
  await seedRun(runId);
});

const seedRun = async (id: typeof runId) => {
  await testDb.insert(bilingualTranslationRuns).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    fileFieldId: ids.fileFieldA1,
    entityVersionId: ids.entityVersionA1,
    sourceLang: "en",
    targetLang: "cs",
    glossary: [],
    status: "queued",
    total: 1,
    requestedBy: ids.userA1,
  });
  await testDb.insert(bilingualTranslationRows).values({
    id: createSafeId<"bilingualTranslationRow">(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    runId: id,
    rowId: sourceBlock.id,
    ordinal: 0,
    kind: "paragraph",
    disposition: "translate",
    dispositionOrigin: "default",
    sourceText: "The parties agree.",
    status: "pending",
  });
};

afterEach(async () => {
  mock.restore();
  await testDb
    .delete(bilingualTranslationRows)
    .where(inArray(bilingualTranslationRows.runId, [runId, retryId]));
  await testDb
    .delete(bilingualTranslationRuns)
    .where(inArray(bilingualTranslationRuns.id, [runId, retryId]));
  await testDb
    .insert(member)
    .values(originalOrganizationMember)
    .onConflictDoNothing();
  await testDb
    .update(member)
    .set({ role: originalOrganizationMember.role })
    .where(eq(member.id, ids.memberA1org));
  await testDb
    .insert(workspaceMembers)
    .values(originalMatterMembers)
    .onConflictDoNothing();
});

afterAll(async () => {
  settingsSpy.mockRestore();
  translateSpy.mockRestore();
  writeSpy.mockRestore();
  fakeS3.stop();
  await releaseRlsFixture();
});

const expectStoppedBeforeReading = async () => {
  await processBilingualRun(
    actor,
    testModelAdmission(actor.organizationId),
    SHAREPOINT_LINKED_WRITE_GATE,
  );
  const run = await readRun();
  expect(run).toMatchObject({
    status: "failed",
    errorCode: "internal",
    outputEntityVersionId: null,
  });
  expect(run?.finishedAt).not.toBeNull();
  expect(sourceReads()).toEqual([]);
  expect(translateSpy).not.toHaveBeenCalled();
  expect(writeSpy).not.toHaveBeenCalled();
};

describe("bilingual run", () => {
  test("a run stops when its requester no longer has access to the matter", async () => {
    await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA1wsA1));
    await expectStoppedBeforeReading();
  });

  test("a run stops when its requester has left the organization", async () => {
    await testDb.delete(member).where(eq(member.id, ids.memberA1org));
    await expectStoppedBeforeReading();
  });

  test("a run stops before model work after a permission-losing role downgrade", async () => {
    await testDb
      .update(member)
      .set({ role: "external" })
      .where(eq(member.id, ids.memberA1org));
    await expectStoppedBeforeReading();
  });

  test("nothing applied fails the run and a new run translates the row again", async () => {
    const run = async (id: typeof runId) =>
      await processBilingualRun(
        actorFor(id),
        testModelAdmission(actor.organizationId),
        SHAREPOINT_LINKED_WRITE_GATE,
      );
    const rows = async (id: typeof runId) =>
      await testDb
        .select({
          status: bilingualTranslationRows.status,
          target: bilingualTranslationRows.targetText,
        })
        .from(bilingualTranslationRows)
        .where(eq(bilingualTranslationRows.runId, id));
    await testDb
      .update(bilingualTranslationRows)
      .set({ rowId: "missing-paragraph" })
      .where(eq(bilingualTranslationRows.runId, runId));
    await run(runId);
    expect(await readRun()).toMatchObject({
      status: "failed",
      errorCode: "apply_failed",
      completed: 0,
      outputEntityVersionId: null,
    });
    expect(await rows(runId)).toEqual([{ status: "failed", target: null }]);
    expect(translateSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).not.toHaveBeenCalled();

    await seedRun(retryId);
    await run(retryId);
    expect(translateSpy).toHaveBeenCalledTimes(2);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(await readRun(retryId)).toMatchObject({
      status: "completed",
      completed: 1,
      outputEntityVersionId: outputVersionId,
    });
    expect(await rows(retryId)).toEqual([
      { status: "translated", target: "[target] The parties agree." },
    ]);
    const output =
      writeSpy.mock.calls.at(0)?.[0].buffer ?? panic("Missing output");
    const saved = await FolioDocxReviewer.fromBuffer(
      new Uint8Array(output).buffer,
    );
    expect(saved.getContentAsText()).toContain("[target] The parties agree.");
  });

  test("a run completes while its requester keeps access", async () => {
    await processBilingualRun(
      actor,
      testModelAdmission(actor.organizationId),
      SHAREPOINT_LINKED_WRITE_GATE,
    );
    expect(await readRun()).toMatchObject({
      status: "completed",
      errorCode: null,
      outputEntityVersionId: outputVersionId,
    });
    expect(sourceReads()).toHaveLength(1);
    expect(translateSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls.at(0)?.[0].authority.type).toBe(
      "current-member",
    );
  });

  test("a run whose requester loses access after model dispatch publishes nothing", async () => {
    downgradeBeforePublication = true;
    await processBilingualRun(
      actor,
      testModelAdmission(actor.organizationId),
      SHAREPOINT_LINKED_WRITE_GATE,
    );
    expect(translateSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const run = await readRun();
    expect(run).toMatchObject({
      status: "failed",
      outputEntityVersionId: null,
    });
    expect(run?.finishedAt).not.toBeNull();
  });
});
