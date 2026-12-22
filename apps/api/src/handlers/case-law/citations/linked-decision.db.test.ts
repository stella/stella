import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import { CITATION_CHECK_CHAT_ANONYMIZED_CODE } from "@stll/api-contract/citation-check";

import { organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources, chatThreads } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createCheckCitation } from "@/api/handlers/case-law/citations/check";
import { citationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { grantedCitationCheckSnapshot } from "@/api/tests/helpers/citation-check-access";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/** One number, held as the court's judgment and as an opinion in the case. */
const SHARED_NUMBER = "C-131/12";
const CLAIM = `The operator controls the data (${SHARED_NUMBER}).`;

const DB_TEST_TIMEOUT_MS = 120_000;

const sourceId = createSafeId<"caseLawSource">();
const judgmentId = createSafeId<"caseLawDecision">();
const opinionId = createSafeId<"caseLawDecision">();
const restrictedSourceId = createSafeId<"caseLawSource">();
const restrictedId = createSafeId<"caseLawDecision">();

const organizationId = mintAuthProviderId<"organization">();
const memberId = mintAuthProviderId<"user">();
const otherMemberId = mintAuthProviderId<"user">();
const plainThreadId = createSafeId<"chatThread">();
const anonymizedThreadId = createSafeId<"chatThread">();
const otherMembersThreadId = createSafeId<"chatThread">();

let client: PGlite;
let memberDb: SafeDb;
let caseLawDb: CaseLawPublicReadDb;

// timeout: embedded Postgres fixture writes share the bounded database-test budget.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  caseLawDb = asTestRaw<CaseLawPublicReadDb>(
    async <T>(fn: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        db,
        async (roleTx) => await fn(asTestRaw(roleTx)),
      ),
  );
  memberDb = asTestRaw<SafeDb>(
    createSafeDb(markRlsDatabase(db), [], organizationId, memberId),
  );
  await db.insert(organization).values({
    id: organizationId,
    name: "Organization",
    slug: organizationId,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
  await db.insert(user).values(
    [memberId, otherMemberId].map((id) => ({
      id,
      name: "Member",
      email: `${id}@example.test`,
    })),
  );
  const thread = { organizationId, title: "Chat", userId: memberId };
  await db.insert(chatThreads).values([
    { ...thread, id: plainThreadId },
    { ...thread, id: anonymizedThreadId, usedAnonymization: true },
    { ...thread, id: otherMembersThreadId, userId: otherMemberId },
  ]);
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ adapterKey: "open", id: sourceId }),
    caseLawSourceRow({
      adapterKey: "restricted",
      id: restrictedSourceId,
      descriptor: {
        license: "restricted",
        attribution: null,
        allowsRedistribution: false,
        allowsDerivedAi: false,
      },
    }),
  ]);
  const stored = {
    sourceId,
    caseNumber: SHARED_NUMBER,
    citationKey: citationKeyOf(SHARED_NUMBER),
    court: "Court of Justice",
    country: "EU",
    decisionDate: "2014-05-13",
    language: "en",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...stored,
      id: judgmentId,
      decisionType: "judgment",
      languageGroupKey: "linked-judgment",
      fulltext: "The operator determines the purposes of the processing.",
    },
    {
      ...stored,
      id: opinionId,
      decisionType: "opinion",
      languageGroupKey: "linked-opinion",
      fulltext: "I propose that the operator is not a controller.",
    },
    // Alike in everything but its source, which is what withholds it.
    {
      ...stored,
      id: restrictedId,
      sourceId: restrictedSourceId,
      decisionType: "judgment",
      languageGroupKey: "linked-restricted",
      fulltext: "The operator determines the purposes of the processing.",
    },
  ]);
}, DB_TEST_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

const requestLinkCheck = async (
  decisionId: SafeId<"caseLawDecision">,
  threadId: SafeId<"chatThread">,
) => {
  const asked: unknown[] = [];
  const principal = { organizationId, userId: memberId };
  const endpoint = createCheckCitation({
    caseLawDb,
    hasDecisionModel: () => true,
    decisionModel: asTestRaw<DecisionModel>({
      provider: "typesafe",
      model: "jev-test",
      keySource: "byok",
      ask: async ({
        questions,
        state,
      }: {
        questions: Record<string, { criteria: Record<string, unknown> }>;
        state: unknown;
      }) => {
        asked.push({ questions, state });
        return await Promise.resolve(
          Result.ok({
            model: "jev-test",
            answers: Object.fromEntries(
              Object.entries(questions).map(([id, { criteria }]) => {
                const choice =
                  Object.keys(criteria).at(0) ?? panic("No option offered");
                return [
                  id,
                  {
                    type: "choice",
                    choice,
                    probabilities: { [choice]: 0.99 },
                    confidence: 0.99,
                  },
                ];
              }),
            ),
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
          }),
        );
      },
    }),
  });
  const response = await endpoint.handler(
    asTestRaw<Parameters<typeof endpoint.handler>[0]>({
      body: { cited: { as: "link", decisionId, threadId }, claim: CLAIM },
      getOrgAISettings: createTestOrgAISettingsGetter(),
      session: { activeOrganizationId: principal.organizationId },
      user: { id: principal.userId },
      memberRole: sessionMemberRole("member"),
      featureAccessSnapshot: grantedCitationCheckSnapshot(principal),
      safeDb: memberDb,
      request: new Request("https://example.test/v1/case/citations/check", {
        method: "POST",
      }),
      route: "/v1/case/citations/check",
      set: { headers: {} },
    }),
  );
  return { asked, response };
};

const checkLink = async (decisionId: SafeId<"caseLawDecision">) => {
  const { asked, response } = await requestLinkCheck(decisionId, plainThreadId);
  if (response instanceof HttpStatusResponse) {
    return panic("The check was refused");
  }
  return { asked, response };
};

// timeout: embedded Postgres role-gated reads share the bounded database-test budget.
test(
  "a linked decision is the one checked, whatever else its number names",
  async () => {
    for (const [id, text, position] of [
      [judgmentId, "determines the purposes", "the court's own holding"],
      [opinionId, "not a controller", "the opinion's own position"],
    ] as const) {
      const { asked, response } = await checkLink(id);
      expect(response).toMatchObject({ status: "checked", decision: { id } });
      expect(asked).toHaveLength(1);
      expect(JSON.stringify(asked)).toContain(text);
      expect(JSON.stringify(asked)).toContain(position);
    }
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: embedded Postgres role-gated reads share the bounded database-test budget.
test.each([
  ["a stored decision that is not public", restrictedId],
  ["an id no decision has", createSafeId<"caseLawDecision">()],
])(
  "a link to %s is not found, and no model is asked",
  async (_case, decisionId) => {
    const { asked, response } = await checkLink(decisionId);
    expect(response).toMatchObject({
      status: "not_found",
      basis: { completeness: "complete" },
    });
    expect(asked).toEqual([]);
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: embedded Postgres role-gated reads share the bounded database-test budget.
test.each([
  [
    "an anonymized chat",
    anonymizedThreadId,
    403,
    CITATION_CHECK_CHAT_ANONYMIZED_CODE,
  ],
  [
    "another member's chat",
    otherMembersThreadId,
    404,
    CHAT_THREAD_NOT_FOUND_ERROR_CODE,
  ],
  [
    "a chat that does not exist",
    createSafeId<"chatThread">(),
    404,
    CHAT_THREAD_NOT_FOUND_ERROR_CODE,
  ],
])(
  "a link in %s is refused, and no model is asked",
  async (_case, threadId, status, code) => {
    const { asked, response } = await requestLinkCheck(judgmentId, threadId);
    if (!(response instanceof HttpStatusResponse)) {
      throw new TypeError("The check was not refused");
    }
    expect(response).toMatchObject({ code: status, response: { code } });
    expect(asked).toEqual([]);
  },
  DB_TEST_TIMEOUT_MS,
);
