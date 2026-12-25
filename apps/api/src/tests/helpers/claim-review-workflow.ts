import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { withTestConfig } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import {
  legalListClaims,
  legalListVerificationBlocks,
  legalListVerificationRuns,
  modelRunBudgets,
  workspaceMembers,
} from "@/api/db/schema";
import { env } from "@/api/env";
import readVerification from "@/api/handlers/lists/verifications/get";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import * as model from "@/api/lib/tanstack-ai-generate";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { matterList } from "@/api/tests/helpers/list-item-workflow";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { type rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

const reviewedClaim = v.object({
  id: v.string(),
  verdict: v.object({ state: v.string() }),
  refs: v.array(v.object({ factEntityId: v.string() })),
  review: v.nullable(
    v.object({
      status: v.nullable(v.string()),
      statusOrigin: v.nullable(v.string()),
      decidedBy: v.nullable(v.string()),
      linkedFactIds: v.array(v.string()),
      eventCount: v.number(),
    }),
  ),
});
const wholeClaim = v.looseObject({ id: v.string(), review: v.unknown() });

/**
 * A finished check of the document against the first matter's chronology: one
 * claim the record supports, one it does not cover, one it contradicts, and
 * an opinion set aside. The run read only the list's first fact.
 */
export const verifiedClaims = async (actors: Actors) => {
  const { people, eventsAbout, ids, testDb } = actors;
  const list = await matterList(actors);
  for (const { id, name } of [list.item, list.beside]) {
    await list.cite(id, name);
  }
  const runId = createSafeId<"legalListVerificationRun">();
  await testDb.insert(legalListVerificationRuns).values({
    id: runId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    requestedBy: people.owner.userId,
    entityId: ids.entityA1,
    fileFieldId: ids.fileFieldA1,
    entityVersionId: ids.entityVersionA1,
    contentSha256: "d".repeat(64),
    evidence: {
      listId: list.listId,
      facts: [
        {
          factEntityId: list.item.id,
          text: list.item.name,
          occurredOn: null,
          occurredOnPrecision: null,
          evidenceKind: null,
          medium: null,
          confidence: null,
          interpretationNote: null,
          sources: [],
        },
      ],
    },
    status: "completed",
  });
  const store = async (
    position: number,
    text: string,
    graded: Pick<
      typeof legalListClaims.$inferInsert,
      "refs" | "score" | "state" | "type"
    >,
  ) => {
    const id = createSafeId<"legalListClaim">();
    const blockId = `p${position}`;
    await testDb.insert(legalListVerificationBlocks).values({
      runId,
      workspaceId: ids.wsA1,
      ordinal: position,
      blockId,
      kind: "docx-block",
      pageNumber: null,
      text,
    });
    await testDb.insert(legalListClaims).values({
      id,
      workspaceId: ids.wsA1,
      runId,
      position,
      text,
      anchor: { type: "docx-block", blockId, start: 0, end: text.length },
      ...graded,
    });
    return {
      id,
      verdict: { state: graded.state },
      refs: (graded.refs ?? []).map(({ factEntityId }) => ({ factEntityId })),
      review: null,
    };
  };
  const citing = [{ factEntityId: list.item.id, rel: "supports" as const }];
  const supported = await store(0, "The parties signed the lease", {
    type: "fact",
    state: "supported",
    score: 90,
    refs: citing,
  });
  const uncovered = await store(1, "The tenant paid the rent", {
    type: "fact",
    state: "nocover",
    score: null,
    refs: [],
  });
  const contradicted = await store(2, "The lease was never signed", {
    type: "fact",
    state: "contradicted",
    score: 10,
    refs: [{ factEntityId: list.item.id, rel: "contradicts" }],
  });
  const setAside = await store(3, "The rent was fair", {
    type: "opinion",
    state: "notverifiable",
    score: null,
    refs: [],
  });

  const open = async <const TClaim extends v.GenericSchema<unknown, unknown>>(
    claim: TClaim,
  ) => {
    const { claims } = await shownBy(
      readVerification,
      v.object({ claims: v.array(claim) }),
      list.send(readVerification, {
        by: "owner",
        method: "GET",
        path: "/verifications/:runId",
        params: { runId },
      }),
    );
    return claims;
  };
  /** The check as a colleague opens it, and what was recorded about it. */
  const read = async () => ({
    claims: new Set(await open(reviewedClaim)),
    events: new Set(
      [...(await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_LIST_VERIFICATION))]
        // Opening the check is itself recorded.
        .filter(({ action }) => action === AUDIT_ACTION.REVIEW),
    ),
  });
  /** One claim whole, with the times its review was stored at. */
  const stored = async (claimId: string) =>
    (await open(wholeClaim)).find(({ id }) => id === claimId);
  const reviewOf = async (claimId: string) => (await stored(claimId))?.review;

  /** The claim once the grader read the list's second fact for the lawyer. */
  const rechecked = ({ id }: { id: string }) => ({
    id,
    verdict: { state: "supported" },
    refs: [{ factEntityId: list.beside.id }],
    review: {
      status: null,
      statusOrigin: null,
      decidedBy: people.lawyer.userId,
      linkedFactIds: [],
      eventCount: 1,
    },
  });

  return {
    list,
    runId,
    rechecked,
    supported,
    uncovered,
    contradicted,
    setAside,
    read,
    stored,
    reviewOf,
    before: {
      claims: new Set([supported, uncovered, contradicted, setAside]),
      events: new Set(),
    },
    reviewed: {
      userId: people.lawyer.userId,
      action: AUDIT_ACTION.REVIEW,
      resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
      resourceId: runId,
    },
  };
};

/**
 * Lets the first organization check claims again; the model finds that the
 * list's second fact supports the one claim it is asked about.
 */
export const withGrader = async (
  { people, ids, testDb }: Actors,
  use: (grader: {
    fields: {
      getOrgAISettings: ReturnType<typeof createTestOrgAISettingsGetter>;
      modelAdmission: ReturnType<typeof testModelAdmission>;
    };
    asked: () => number;
  }) => Promise<void>,
) => {
  // The grading asks whether the person is still on the matter, and their
  // invitation needs a confirmed address.
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId })
    .onConflictDoNothing();
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, people.lawyer.userId));
  await testDb
    .insert(modelRunBudgets)
    .values({ organizationId: ids.orgA, runKind: "list-run" })
    .onConflictDoNothing();
  const grade = spyOn(model, "generateTanStackObjectForTask").mockResolvedValue(
    {
      grades: [
        {
          claimId: "C1",
          statedDate: null,
          verdict: "supported",
          score: 84,
          refs: [{ factId: "F2", rel: "supports" }],
          conflict: null,
          qualifiers: [],
        },
      ],
    },
  );
  try {
    await withTestConfig(env, async ({ setConfig }) => {
      setConfig("FEATURE_LEGAL_LISTS", true);
      setConfig(
        "API_FEATURE_ACCESS_GRANTS",
        organizationFeatureGrants(ids.orgA, [
          LEGAL_LISTS_FEATURE_ID,
          LIST_VERIFICATION_FEATURE_ID,
        ]),
      );
      await use({
        fields: {
          getOrgAISettings: createTestOrgAISettingsGetter({
            orgAIConfig: wireOrgAIConfig({
              provider: "openai",
              apiKey: "fixture",
              chatModel: "gpt-5.4-mini",
            }),
          }),
          modelAdmission: testModelAdmission(
            ids.orgA,
            "list-verification.recheck",
          ),
        },
        asked: () => grade.mock.calls.length,
      });
    });
  } finally {
    grade.mockRestore();
  }
};
