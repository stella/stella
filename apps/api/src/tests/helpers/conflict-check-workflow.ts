import * as v from "valibot";

import { conflictChecks } from "@/api/db/schema";
import readCheck from "@/api/handlers/conflict-checks/get";
import listChecks from "@/api/handlers/conflict-checks/list";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CONFLICT_CHECK_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { type rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Reader = "intern" | "lawyer" | "owner" | "stranger";

export const conflictCheckFeatures = [CONFLICT_CHECK_FEATURE_ID] as const;

/** A check a lawyer ran that found a potential conflict, and one beside it. */
export const conflictCheckActors = async ({
  request,
  eventsAbout,
  people,
  testDb,
}: Actors) => {
  const check = (title: string) => ({
    id: createSafeId<"conflictCheck">(),
    title,
    outcome: "potential_conflict" as const,
    decision: "pending" as const,
  });
  const target = check("Lease dispute");
  const kept = check("Share purchase");
  const { organizationId, userId } = people.lawyer;
  const createdAt = new Date("2026-11-02T10:00:00Z");
  await testDb.insert(conflictChecks).values(
    [target, kept].map((row) => ({
      ...row,
      organizationId,
      createdAt,
      runBy: userId,
      parties: [],
      results: {
        version: 1 as const,
        contactsScreened: 2,
        gaps: [],
        parties: [],
      },
    })),
  );
  const listed = async () => {
    const { items } = await shownBy(
      listChecks,
      v.object({
        items: v.array(
          v.object({
            id: v.string(),
            title: v.nullable(v.string()),
            outcome: v.string(),
            decision: v.string(),
            workspaceId: v.nullable(v.string()),
          }),
        ),
      }),
      request(listChecks, {
        by: "owner",
        features: conflictCheckFeatures,
        method: "GET",
        route: "/v1/conflict-checks",
        query: {},
      }),
    );
    return new Set(items);
  };
  const decision = async (checkId: SafeId<"conflictCheck">, by: Reader) =>
    await shownBy(
      readCheck,
      v.object({
        decision: v.string(),
        decisionRevision: v.number(),
        decisionNote: v.nullable(v.string()),
        consentReference: v.nullable(v.string()),
        decidedBy: v.nullable(v.object({ userId: v.string() })),
      }),
      request(readCheck, {
        by,
        features: conflictCheckFeatures,
        method: "GET",
        route: "/v1/conflict-checks/:checkId",
        params: { checkId },
      }),
    );
  const events = async () =>
    await eventsAbout(AUDIT_RESOURCE_TYPE.CONFLICT_CHECK);
  /** The whole check as its readers get it, before anyone decided on it. */
  const view = (row: typeof target) => ({
    ...row,
    workspaceId: null,
    coverage: { contactsScreened: 2, gaps: [] },
    parties: [],
    decisionRevision: 0,
    decisionNote: null,
    consentReference: null,
    decidedBy: null,
    decidedAt: null,
    runBy: { userId, name: "Admin" },
    createdAt: createdAt.toISOString(),
  });
  return { target, kept, listed, decision, events, view };
};

export const CONFLICT_CHECK_MISSING = {
  code: 404,
  response: { code: "not_found", message: "Conflict check not found" },
} as const;
