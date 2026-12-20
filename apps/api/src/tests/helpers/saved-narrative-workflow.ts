import { eq } from "drizzle-orm";

import { savedTimeNarratives } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

const seedNarratives = async ({
  context,
  scopedRead,
  organizationId,
  userId,
  readEvents,
}: BillingWorkflow) => {
  const target = {
    id: createSafeId<"savedTimeNarrative">(),
    userId,
    name: "Review",
    narrative: "Revize smlouvy",
    narrativeLanguage: "cs-CZ",
  };
  const other = {
    ...target,
    id: createSafeId<"savedTimeNarrative">(),
    name: "Draft",
    narrative: "Draft contract",
    narrativeLanguage: null,
  };
  const peerId = createSafeId<"savedTimeNarrative">();
  const peer = context("DELETE", "member", { personalId: peerId });
  const copy = { ...target, id: peerId, userId: peer.user.id };
  await scopedRead(async (tx) => {
    await tx
      .insert(savedTimeNarratives)
      .values([target, other].map((row) => ({ ...row, organizationId })));
  });
  await peer.scopedDb(async (tx) => {
    await tx.insert(savedTimeNarratives).values({ ...copy, organizationId });
  });
  const list = async (scope: typeof scopedRead) =>
    await scope(
      async (tx) =>
        new Set(
          await tx
            .select({
              id: savedTimeNarratives.id,
              userId: savedTimeNarratives.userId,
              name: savedTimeNarratives.name,
              narrative: savedTimeNarratives.narrative,
              narrativeLanguage: savedTimeNarratives.narrativeLanguage,
            })
            .from(savedTimeNarratives)
            .where(eq(savedTimeNarratives.organizationId, organizationId)),
        ),
    );
  const read = async () => ({
    own: await list(scopedRead),
    peer: await list(peer.scopedDb),
    events: await scopedRead(readEvents),
  });

  return { context, target, other, peerId, copy, read, userId };
};
export const withNarratives = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedNarratives>>) => Promise<void>,
) =>
  await withBillingWorkflow(
    databaseUrl,
    "saved-time-narratives",
    async (fixture) => await run(await seedNarratives(fixture)),
  );
