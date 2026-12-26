/**
 * The launcher's first-screen call: a document version that already has a
 * cached party detection answers from that row alone, with no model call and
 * no write; a version that does not reaches the model, and a provider failure
 * there answers with the status that names it rather than an opaque 500.
 */

import { Result } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { REQUEST_OUT_OF_TIME_CODE } from "@stll/api-contract/refusal-constants";

import {
  documentReviewParties,
  entities,
  entityVersions,
  fields,
  workspaces,
} from "@/api/db/schema";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { toSafeId } from "@/api/lib/branded-types";
import type { detectReviewParties } from "@/api/lib/document-review/parties";
import type { fetchAndPrepareReviewFiles } from "@/api/lib/document-review/prepare-review-files";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import {
  modelStepFailure,
  PROVIDER_FAILURE_CASES,
} from "@/api/tests/helpers/provider-failure-cases";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import reviewParties, { createReviewParties } from "./parties";

type ReviewPartiesCtx = Parameters<typeof reviewParties.handler>[0];

const WORKSPACE_ID = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000001",
);
const ENTITY_ID = toSafeId<"entity">("00000000-0000-0000-0000-000000000002");
const ENTITY_VERSION_ID = toSafeId<"entityVersion">(
  "00000000-0000-0000-0000-000000000003",
);
const FIELD_ID = toSafeId<"field">("00000000-0000-0000-0000-000000000004");
const USER_ID = toSafeId<"user">("user_01JQ8Z3W6R5K2N4P7T9V1X3Y5A");

const fileContent = {
  version: 1 as const,
  type: "file" as const,
  id: "00000000-0000-0000-0000-000000000005",
  fileName: "agreement.docx",
  mimeType: DOCX_MIME_TYPE,
  sizeBytes: 1024,
  encrypted: false,
  sha256Hex: "a".repeat(64),
  pdfFileId: null,
};

const entityRow = {
  id: ENTITY_ID,
  workspaceId: WORKSPACE_ID,
  currentVersion: {
    id: ENTITY_VERSION_ID,
    fields: [{ id: FIELD_ID, content: fileContent }],
  },
};

const cachedParties = [
  { role: "Purchaser", name: "Example Holdings a.s." },
  { role: "Seller", name: null },
];

/** A BYOK org whose `pdf` role resolves, so the availability guard passes. */
const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

const createHarness = ({
  cachedRows = [{ parties: cachedParties }],
  invalidation,
  mode = "detect",
}: {
  cachedRows?: { parties: typeof cachedParties }[];
  mode?: "cached" | "detect";
  invalidation?: "workspace" | "version";
} = {}) => {
  let insertCalled = false;
  let invalidated = false;
  const writtenTables: unknown[] = [];
  const { safeDb, scopedDb } = createScopedDbMock({
    query: {
      entities: { findMany: async () => [entityRow] },
    },
    select: () => ({
      from: (table: unknown) => {
        let result: unknown[];
        if (table === entities) {
          result = [{ id: ENTITY_ID }];
        } else if (table === fields) {
          result = [{ id: FIELD_ID }];
        } else if (table === documentReviewParties) {
          result = cachedRows;
        } else if (
          table === workspaces &&
          !(invalidated && invalidation === "workspace")
        ) {
          result = [{ id: WORKSPACE_ID }];
        } else if (
          table === entityVersions &&
          !(invalidated && invalidation === "version")
        ) {
          result = [{ id: ENTITY_VERSION_ID }];
        } else {
          result = [];
        }
        return {
          where: () => ({
            limit: async () => result,
            for: async () => result,
          }),
        };
      },
    }),
    insert: (table: unknown) => {
      writtenTables.push(table);
      insertCalled = true;
      return {
        values: ({ parties }: { parties: typeof cachedParties }) => ({
          onConflictDoUpdate: async () => {
            cachedRows.splice(0, cachedRows.length, { parties });
          },
        }),
      };
    },
  });

  const context = createTestHandlerContext<ReviewPartiesCtx>({
    audit: NO_AUDIT,
    body: { mode, target: { entityId: ENTITY_ID, fileFieldId: FIELD_ID } },
    workspaceId: WORKSPACE_ID,
    safeDb,
    scopedDb,
    session: {
      activeOrganizationId: toSafeId<"organization">("org_test_parties"),
    },
    user: { id: USER_ID },
    orgAIConfig,
  });

  return {
    context,
    insertCalled: () => insertCalled,
    writtenTables,
    invalidate: () => {
      invalidated = true;
    },
  };
};

/** A prepared DOCX target: the detection fake never reads it. */
const prepareReviewFilesFake = asTestRaw<typeof fetchAndPrepareReviewFiles>(
  async () => await Promise.resolve([{ kind: "docx" }]),
);

const partiesFailingWith = (cause: unknown): typeof detectReviewParties =>
  asTestRaw<typeof detectReviewParties>(
    async () => await Promise.resolve(Result.err(modelStepFailure(cause))),
  );

describe("reviewParties", () => {
  test("cached miss skips model, file preparation, and usage admission", async () => {
    const harness = createHarness({
      cachedRows: [],
      mode: "cached",
    });
    const { insertCalled, writtenTables } = harness;
    // A cached read must work even when model admission is unavailable.
    const context = {
      ...harness.context,
      getOrgAISettings: mock(
        createTestOrgAISettingsGetter({
          orgAIConfig: null,
          orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ownKeyRequired,
        }),
      ),
    };
    let modelCalls = 0;
    let fileCalls = 0;
    const handler = createReviewParties({
      detectParties: asTestRaw<typeof detectReviewParties>(async () => {
        modelCalls += 1;
        return await Promise.resolve(Result.ok(cachedParties));
      }),
      prepareReviewFiles: asTestRaw<typeof fetchAndPrepareReviewFiles>(
        async () => {
          fileCalls += 1;
          return await Promise.resolve([]);
        },
      ),
    });
    expect(await handler.handler(context)).toEqual({
      type: "not-detected",
      entityVersionId: ENTITY_VERSION_ID,
    });
    expect(context.getOrgAISettings).not.toHaveBeenCalled();
    expect(modelCalls).toBe(0);
    expect(fileCalls).toBe(0);
    expect(writtenTables).toEqual([]);
    expect(insertCalled()).toBe(false);
  });

  test("explicit detection caches once for subsequent cached and detect requests", async () => {
    const { context } = createHarness({ cachedRows: [] });
    let modelCalls = 0;
    const handler = createReviewParties({
      detectParties: asTestRaw<typeof detectReviewParties>(async () => {
        modelCalls += 1;
        return await Promise.resolve(Result.ok(cachedParties));
      }),
      prepareReviewFiles: prepareReviewFilesFake,
    });
    const answer = {
      type: "cached",
      entityVersionId: ENTITY_VERSION_ID,
      parties: cachedParties,
    } as const;
    expect(await handler.handler(context)).toEqual(answer);
    context.body.mode = "cached";
    expect(await handler.handler(context)).toEqual(answer);
    context.body.mode = "detect";
    expect(await handler.handler(context)).toEqual(answer);
    expect(modelCalls).toBe(1);
  });

  test("answers from the cached row without a model call or a write", async () => {
    const { context, insertCalled } = createHarness();

    const result = await reviewParties.handler(context);

    expect(result).toEqual({
      type: "cached",
      entityVersionId: ENTITY_VERSION_ID,
      parties: cachedParties,
    });
    expect(insertCalled()).toBe(false);
  });

  test("persists detected parties when the target remains available", async () => {
    const { context, insertCalled } = createHarness({
      cachedRows: [],
    });
    const handler = createReviewParties({
      detectParties: asTestRaw<typeof detectReviewParties>(
        async () => await Promise.resolve(Result.ok(cachedParties)),
      ),
      prepareReviewFiles: prepareReviewFilesFake,
    });

    const result = await handler.handler(context);

    expect(result).toEqual({
      type: "cached",
      entityVersionId: ENTITY_VERSION_ID,
      parties: cachedParties,
    });
    expect(insertCalled()).toBe(true);
  });

  test("asks no model once reading the file took all of the time", async () => {
    const { context, insertCalled } = createHarness({ cachedRows: [] });
    const detectParties = mock(
      async () => await Promise.resolve(Result.ok(cachedParties)),
    );
    const startedAt = 1000;
    const clock = spyOn(performance, "now").mockReturnValue(startedAt);
    const handler = createReviewParties({
      detectParties: asTestRaw<typeof detectReviewParties>(detectParties),
      prepareReviewFiles: asTestRaw<typeof fetchAndPrepareReviewFiles>(
        async () => {
          clock.mockReturnValue(startedAt + REQUEST_WORK_LIMIT_MS);
          return await Promise.resolve([{ kind: "docx" }]);
        },
      ),
    });
    try {
      expect(await handler.handler(context)).toMatchObject({
        code: 503,
        response: { code: REQUEST_OUT_OF_TIME_CODE },
      });
    } finally {
      clock.mockRestore();
    }
    expect(detectParties).not.toHaveBeenCalled();
    expect(insertCalled()).toBe(false);
  });

  for (const unavailable of ["workspace", "version"] as const) {
    test(`returns 404 when ${unavailable} wins during detection`, async () => {
      const { context, insertCalled, invalidate } = createHarness({
        cachedRows: [],
        invalidation: unavailable,
      });
      const handler = createReviewParties({
        detectParties: asTestRaw<typeof detectReviewParties>(async () => {
          invalidate();
          return await Promise.resolve(Result.ok(cachedParties));
        }),
        prepareReviewFiles: prepareReviewFilesFake,
      });

      const result = await handler.handler(context);

      if (!("code" in result)) {
        throw new Error("Expected target-unavailable response");
      }
      expect(result.code).toBe(404);
      expect(result.response).toMatchObject({
        message: "Document review target is no longer available",
      });
      expect(insertCalled()).toBe(false);
    });
  }

  for (const { cause, message, name, status } of PROVIDER_FAILURE_CASES) {
    test(`answers ${name} with the status that names it`, async () => {
      const { context, insertCalled } = createHarness({ cachedRows: [] });
      const handler = createReviewParties({
        detectParties: partiesFailingWith(cause),
        prepareReviewFiles: prepareReviewFilesFake,
      });

      const result = await handler.handler(context);

      if (!("code" in result)) {
        throw new Error("Expected the provider failure to return a status");
      }
      expect(result.code).toBe(status);
      expect(result.response).toMatchObject({ message });
      // A failed detection has nothing to cache: the row would answer every
      // later call for this version with a result no model produced.
      expect(insertCalled()).toBe(false);
    });
  }
});
