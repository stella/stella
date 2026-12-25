import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core";
import {
  createBilingualDocx,
  readBilingualDocx,
} from "@stll/folio-core/server";

import { bilingualTranslationRuns } from "@/api/db/schema";
import create from "@/api/handlers/bilingual-translations/create-run";
import type { BilingualRunStatus } from "@/api/lib/bilingual/contract";
import { flattenBilingualRows } from "@/api/lib/bilingual/rows";
import * as queue from "@/api/lib/bilingual/run-queue";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const BUCKET = process.env["S3_BUCKET"] ?? "stella";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
let fakeS3: FakeS3;
let rowIds: string[];
// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
  fakeS3 = startFakeS3();
  const source = createEmptyDocument({
    preset: createStellaStyleDocumentPreset(),
  });
  source.package.document.content = [
    {
      type: "paragraph",
      content: [
        {
          type: "run",
          content: [{ type: "text", text: "The parties agree." }],
        },
      ],
    },
  ];
  const { buffer } = await createBilingualDocx(await createDocx(source), {
    targetStyleSuffix: "cs",
  });
  rowIds = flattenBilingualRows(await readBilingualDocx(buffer)).units.map(
    ({ rowId }) => rowId,
  );
  expect(rowIds).toHaveLength(1);
  const { ids } = fixture;
  fakeS3.put(
    BUCKET,
    createFileKey({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      fileId: ids.fileObjectA1,
      mimeType: DOCX_MIME_TYPE,
    }),
    new Uint8Array(buffer),
    DOCX_MIME_TYPE,
  );
}, 120_000);
afterAll(async () => {
  fakeS3.stop();
  await releaseRlsFixture();
});

/** Starts a translation whose queue fails once the run is in the given state. */
const startWhileQueueFails = async (status: BilingualRunStatus) => {
  const { testDb, ids } = fixture;
  const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
  const scope = { organizationId, workspaceIds: [workspaceId], userId };
  const started: SafeId<"bilingualTranslationRun">[] = [];
  const enqueue = spyOn(queue, "enqueueBilingualRun").mockImplementation(
    committedEnqueue("enqueueBilingualRun", async ({ runId }) => {
      started.push(runId);
      await testDb
        .update(bilingualTranslationRuns)
        .set({ status })
        .where(eq(bilingualTranslationRuns.id, runId));
      await Promise.reject(new DOMException("No answer", "TimeoutError"));
    }),
  );
  try {
    const answer: unknown = await create.handler(
      createTestHandlerContext<Parameters<typeof create.handler>[0]>({
        workspaceId,
        params: { workspaceId },
        body: {
          entityId: ids.entityA1,
          fieldId: ids.fileFieldA1,
          entityVersionId: ids.entityVersionA1,
          sourceLang: "en",
          targetLang: "cs",
          glossary: [],
          rows: rowIds.map((rowId) => ({ rowId, disposition: "translate" })),
        },
        user: { id: userId },
        session: { activeOrganizationId: organizationId },
        safeDb: memberSafeDb(testDb, scope),
        scopedDb: memberScopedDb(testDb, scope),
        audit: () => undefined,
      }),
    );
    const runs = await testDb
      .select({
        id: bilingualTranslationRuns.id,
        status: bilingualTranslationRuns.status,
        errorCode: bilingualTranslationRuns.errorCode,
      })
      .from(bilingualTranslationRuns)
      .where(inArray(bilingualTranslationRuns.id, started));
    return { answer, runs };
  } finally {
    enqueue.mockRestore();
    await testDb
      .delete(bilingualTranslationRuns)
      .where(inArray(bilingualTranslationRuns.id, started));
  }
};

test("a translation the queue did not take is failed", async () => {
  const { answer, runs } = await startWhileQueueFails("queued");
  expect(answer).toMatchObject({ code: 500 });
  expect(runs).toMatchObject([
    { status: "failed", errorCode: "enqueue_failed" },
  ]);
});

test("a translation that is already running goes on when the queue does not answer", async () => {
  const { answer, runs } = await startWhileQueueFails("running");
  expect(runs).toMatchObject([{ status: "running", errorCode: null }]);
  expect(answer).toEqual({ runId: runs.at(0)?.id });
});

test("a translation cancelled while the queue did not answer is not started", async () => {
  const { answer, runs } = await startWhileQueueFails("cancelled");
  expect(answer).toMatchObject({ code: 500 });
  expect(runs).toMatchObject([{ status: "cancelled", errorCode: null }]);
});
