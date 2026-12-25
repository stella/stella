import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { BYOK_DEFAULT_MODELS } from "@stll/ai-catalog";

import { documentReviewRuns } from "@/api/db/schema";
import create from "@/api/handlers/document-reviews/create-run";
import { createDocumentReviewRunBodySchema } from "@/api/handlers/document-reviews/schemas";
import { toSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/document-review/run-queue";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(async () => await releaseRlsFixture());

const position = {
  mode: "extract",
  sourceId: Bun.randomUUIDv7(),
  issue: "Termination notice",
  enabled: true,
  ask: {
    question: "How much notice must the tenant give before termination?",
    content: { version: 1, type: "text" },
  },
} satisfies Position;

/** Starts a review whose queue fails once the run is in the given state. */
const startWhileQueueFails = async (status: "queued" | "running") => {
  const { testDb, ids } = fixture;
  const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
  const scope = { organizationId, workspaceIds: [workspaceId], userId };
  const enqueue = spyOn(queue, "enqueueDocumentReviewRun").mockImplementation(
    committedEnqueue("enqueueDocumentReviewRun", async ({ runId }) => {
      await testDb
        .update(documentReviewRuns)
        .set({ status })
        .where(eq(documentReviewRuns.id, toSafeId<"documentReviewRun">(runId)));
      await Promise.reject(new DOMException("No answer", "TimeoutError"));
    }),
  );
  try {
    const answer = await create.handler(
      createTestHandlerContext<Parameters<typeof create.handler>[0]>({
        workspaceId,
        params: { workspaceId },
        body: v.parse(createDocumentReviewRunBodySchema, {
          target: { entityId: ids.entityA1, fileFieldId: ids.fileFieldA1 },
          playbookId: null,
          positions: [position],
          references: [],
          perspective: { type: "neutral" },
          skipped: [],
        }),
        user: { id: userId },
        session: { activeOrganizationId: organizationId },
        orgAIConfig: {
          providers: [{ provider: "openai", apiKey: "offline-provider-key" }],
          overrideModels: {
            pdf: {
              provider: "openai",
              modelId: BYOK_DEFAULT_MODELS.openai.pdf.modelId,
            },
          },
          decision: null,
        },
        getActiveWorkspaceIds: async () => [workspaceId],
        getAccessibleWorkspaces: async () => [
          { id: workspaceId, status: "active" },
        ],
        getWorkspaceAccess: async () => ({ id: workspaceId, status: "active" }),
        safeDb: memberSafeDb(testDb, scope),
        scopedDb: memberScopedDb(testDb, scope),
        audit: () => undefined,
      }),
    );
    const runs = await testDb
      .select({
        id: documentReviewRuns.id,
        status: documentReviewRuns.status,
        errorCode: documentReviewRuns.errorCode,
      })
      .from(documentReviewRuns)
      .where(eq(documentReviewRuns.workspaceId, workspaceId));
    return { answer, runs };
  } finally {
    enqueue.mockRestore();
    await testDb
      .delete(documentReviewRuns)
      .where(eq(documentReviewRuns.workspaceId, workspaceId));
  }
};

test("a review the queue did not take is failed", async () => {
  const { answer, runs } = await startWhileQueueFails("queued");
  expect(answer).toMatchObject({ code: 500 });
  expect(runs).toMatchObject([
    { status: "failed", errorCode: "enqueue_failed" },
  ]);
});

test("a review that is already running stays running when the queue does not answer", async () => {
  const { answer, runs } = await startWhileQueueFails("running");
  expect(runs).toMatchObject([{ status: "running", errorCode: null }]);
  expect(answer).toMatchObject({ runId: runs.at(0)?.id });
});
