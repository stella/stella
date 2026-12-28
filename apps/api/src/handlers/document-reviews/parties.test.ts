/**
 * The launcher's first screen: the parties of a stored document version are
 * read by the model once, on request, and answered from their row afterwards.
 * Whatever fails on the way leaves no row that would answer later calls.
 */

import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { REQUEST_OUT_OF_TIME_CODE } from "@stll/api-contract/refusal-constants";

import {
  documentReviewParties,
  entityVersions,
  workspaces,
} from "@/api/db/schema";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { createSafeId } from "@/api/lib/branded-types";
import { REVIEW_PARTIES_PROMPT_VERSION } from "@/api/lib/document-review/parties";
import type { detectReviewParties } from "@/api/lib/document-review/parties";
import type { fetchAndPrepareReviewFiles } from "@/api/lib/document-review/prepare-review-files";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import { memberSafeDb } from "@/api/tests/helpers/application-role-db";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  modelStepFailure,
  PROVIDER_FAILURE_CASES,
} from "@/api/tests/helpers/provider-failure-cases";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createReviewParties } from "./parties";

const PARTIES = [
  { role: "Purchaser", name: "Example Holdings a.s." },
  { role: "Seller", name: null },
];

/** An organization with its own key, whose model for documents resolves. */
const OWN_KEY = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

type AskOptions = {
  mode: "cached" | "detect";
  /** What the model answers, after whatever happens meanwhile. */
  detect?: () => Promise<Awaited<ReturnType<typeof detectReviewParties>>>;
  /** Runs while the file is read from storage. */
  whileReading?: () => void;
  orgAIConfig?: OrgAIConfig | null;
};

/** Asks for the parties of the matter's document; counts what it cost. */
const ask = async ({
  mode,
  detect = async () => await Promise.resolve(Result.ok(PARTIES)),
  whileReading,
  orgAIConfig = OWN_KEY,
}: AskOptions) => {
  const cost = { filesRead: 0, modelCalls: 0 };
  const handler = createReviewParties({
    detectParties: async () => {
      cost.modelCalls += 1;
      return await detect();
    },
    prepareReviewFiles: asTestRaw<typeof fetchAndPrepareReviewFiles>(
      async () => {
        cost.filesRead += 1;
        whileReading?.();
        return await Promise.resolve([{ kind: "docx" }]);
      },
    ),
  });
  const answer: unknown = await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      audit: NO_AUDIT,
      body: {
        mode,
        target: { entityId: ids.entityA1, fileFieldId: ids.fileFieldA1 },
      },
      orgAIConfig,
      orgAIConfigStatus:
        orgAIConfig === null
          ? ORG_AI_CONFIG_STATUS.ownKeyRequired
          : ORG_AI_CONFIG_STATUS.ok,
      safeDb: memberSafeDb(database, {
        organizationId: ids.orgA,
        workspaceIds: [ids.wsA1],
        userId: ids.userA1,
      }),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
  return { answer, ...cost };
};

const storedParties = async () =>
  await database
    .select({
      workspaceId: documentReviewParties.workspaceId,
      entityVersionId: documentReviewParties.entityVersionId,
      promptVersion: documentReviewParties.promptVersion,
      parties: documentReviewParties.parties,
    })
    .from(documentReviewParties)
    .where(eq(documentReviewParties.organizationId, ids.orgA));

const detected = () => ({
  type: "cached",
  entityVersionId: ids.entityVersionA1,
  parties: PARTIES,
});
const stored = () => ({
  workspaceId: ids.wsA1,
  entityVersionId: ids.entityVersionA1,
  promptVersion: REVIEW_PARTIES_PROMPT_VERSION,
  parties: PARTIES,
});
const NOTHING_SPENT = { filesRead: 0, modelCalls: 0 };

test("the model reads a version once, on request; afterwards its stored parties answer", async () => {
  // Asking what is stored needs no model, not even an available one.
  expect(await ask({ mode: "cached", orgAIConfig: null })).toEqual({
    answer: { type: "not-detected", entityVersionId: ids.entityVersionA1 },
    ...NOTHING_SPENT,
  });
  expect(await storedParties()).toEqual([]);

  expect(await ask({ mode: "detect" })).toEqual({
    answer: detected(),
    filesRead: 1,
    modelCalls: 1,
  });
  expect(await storedParties()).toEqual([stored()]);

  for (const mode of ["cached", "detect"] as const) {
    expect(await ask({ mode, orgAIConfig: null })).toEqual({
      answer: detected(),
      ...NOTHING_SPENT,
    });
  }
});

test("parties read with an earlier prompt are read again and replaced", async () => {
  await database.insert(documentReviewParties).values({
    ...stored(),
    id: createSafeId<"documentReviewParty">(),
    organizationId: ids.orgA,
    entityId: ids.entityA1,
    promptVersion: REVIEW_PARTIES_PROMPT_VERSION - 1,
    parties: [{ role: "Party", name: null }],
  });

  expect(await ask({ mode: "cached" })).toMatchObject({
    answer: { type: "not-detected" },
  });
  expect(await ask({ mode: "detect" })).toMatchObject({
    answer: detected(),
    modelCalls: 1,
  });
  expect(await storedParties()).toEqual([stored()]);
});

describe("nothing is stored", () => {
  test.each([
    {
      gone: "the matter is being deleted",
      remove: async () =>
        await database
          .update(workspaces)
          .set({ status: "deleting" })
          .where(eq(workspaces.id, ids.wsA1)),
    },
    {
      gone: "the version was deleted",
      remove: async () =>
        await database
          .update(entityVersions)
          .set({ deletedAt: new Date("2026-03-02T09:00:00Z") })
          .where(eq(entityVersions.id, ids.entityVersionA1)),
    },
  ])("when $gone while the model reads", async ({ remove }) => {
    const { answer, modelCalls } = await ask({
      mode: "detect",
      detect: async () => {
        await remove();
        return Result.ok(PARTIES);
      },
    });
    expect(modelCalls).toBe(1);
    expect(answer).toEqual({
      code: 404,
      response: { message: "Document review target is no longer available" },
    });
    expect(await storedParties()).toEqual([]);
  });

  test("and no model asked once reading the file took all of the time", async () => {
    const startedAt = 1000;
    const clock = spyOn(performance, "now").mockReturnValue(startedAt);
    try {
      expect(
        await ask({
          mode: "detect",
          whileReading: () => {
            clock.mockReturnValue(startedAt + REQUEST_WORK_LIMIT_MS);
          },
        }),
      ).toMatchObject({
        answer: { code: 503, response: { code: REQUEST_OUT_OF_TIME_CODE } },
        filesRead: 1,
        modelCalls: 0,
      });
    } finally {
      clock.mockRestore();
    }
    expect(await storedParties()).toEqual([]);
  });

  test.each([...PROVIDER_FAILURE_CASES])(
    "after $name, which the answer names",
    async ({ cause, message, status }) => {
      const { answer } = await ask({
        mode: "detect",
        detect: async () =>
          await Promise.resolve(Result.err(modelStepFailure(cause))),
      });
      expect(answer).toMatchObject({ code: status, response: { message } });
      expect(await storedParties()).toEqual([]);
    },
  );
});
