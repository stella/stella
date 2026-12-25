import { eq } from "drizzle-orm";

import { legalHolds } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  type HoldTarget,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

/** Holds on the first matter and its document, and what they keep from deletion. */
export const legalHoldActors = ({
  people,
  eventsAbout,
  ids,
  testDb,
}: Actors) => {
  const { organizationId, userId } = people.owner;
  const matter = {
    scopeType: "matter" as const,
    workspaceId: ids.wsA1,
    entityId: null,
  };
  const documentScope = (entityId: SafeId<"entity">) => ({
    scopeType: "entity" as const,
    workspaceId: null,
    entityId,
  });
  const document = documentScope(ids.entityA1);
  const scopedDb = createScopedDb(testDb, [ids.wsA1], organizationId, userId);
  const held = async (target: HoldTarget) => {
    const answer = await scopedDb(
      async (tx) =>
        await requireNoHold({
          tx: testTransaction(tx),
          organizationId,
          target,
        }),
    );
    return answer.isErr();
  };
  const place = async (scope: typeof matter | typeof document) => {
    const hold = {
      id: createSafeId<"legalHold">(),
      ...scope,
      reason: "Dispute over the lease",
      releasedBy: null,
      releaseReason: null,
    };
    await testDb
      .insert(legalHolds)
      .values({ ...hold, organizationId, placedBy: userId });
    return hold;
  };
  const read = async () => ({
    holds: new Set(
      await testDb
        .select({
          id: legalHolds.id,
          scopeType: legalHolds.scopeType,
          workspaceId: legalHolds.workspaceId,
          entityId: legalHolds.entityId,
          reason: legalHolds.reason,
          releasedBy: legalHolds.releasedBy,
          releaseReason: legalHolds.releaseReason,
        })
        .from(legalHolds),
    ),
    matterHeld: await held({ type: "matter", workspaceId: ids.wsA1 }),
    documentHeld: await held({ type: "entity", entityId: ids.entityA1 }),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.LEGAL_HOLD),
  });
  const placedAt = async (id: string) => {
    const [row] = await testDb
      .select({ createdAt: legalHolds.placedAt })
      .from(legalHolds)
      .where(eq(legalHolds.id, toSafeId<"legalHold">(id)));
    return row;
  };
  return { matter, document, documentScope, place, placedAt, read };
};

export const HOLD_TARGET_MISSING = {
  code: 404,
  response: {
    code: "legal_hold_target_not_found",
    message: "Matter or item not found.",
  },
} as const;
