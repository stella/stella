import { eq } from "drizzle-orm";
import * as v from "valibot";

import { savedTimeNarratives } from "@/api/db/schema";
import listNarratives from "@/api/handlers/saved-time-narratives/list";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { type billingActors, shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof billingActors>>;

/** An intern and a lawyer of one firm, each with a narrative of their own. */
export const savedNarratives = async ({
  people,
  request,
  eventsAbout,
  testDb,
}: Actors) => {
  const createdAt = new Date("2026-11-02T10:00:00Z");
  const seed = async (by: "intern" | "lawyer", name: string) => {
    const row = {
      id: createSafeId<"savedTimeNarrative">(),
      name,
      narrative: `${name} narrative`,
      narrativeLanguage: null,
    };
    const { organizationId, userId } = people[by];
    await testDb.insert(savedTimeNarratives).values({
      ...row,
      organizationId,
      userId,
      createdAt,
      updatedAt: createdAt,
    });
    return row;
  };
  const own = await seed("intern", "Client call");
  const colleague = await seed("lawyer", "Court hearing");
  const listed = async (by: "intern" | "lawyer") => {
    const { items } = await shownBy(
      listNarratives,
      v.object({
        items: v.array(
          v.object({
            id: v.string(),
            name: v.string(),
            narrative: v.string(),
            narrativeLanguage: v.nullable(v.string()),
          }),
        ),
      }),
      request(listNarratives, {
        by,
        method: "GET",
        route: "/v1/saved-time-narratives",
        query: {},
      }),
    );
    return items;
  };
  const read = async () => ({
    own: await listed("intern"),
    colleague: await listed("lawyer"),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.SAVED_TIME_NARRATIVE),
  });
  return { own, colleague, createdAt, read };
};

const seedNarratives = async ({
  context,
  scopedRead,
  organizationId,
  userId,
  readEvents,
}: BillingWorkflow) => {
  const createdAt = new Date("2026-11-02T10:00:00Z");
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
      .values(
        [target, other].map((row) => ({ ...row, organizationId, createdAt })),
      );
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

  return { context, createdAt, target, other, peerId, copy, read, userId };
};

/** The same journey over a Postgres database: two entries of one person and a
 *  colleague's copy of the first. */
export const withNarratives = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedNarratives>>) => Promise<void>,
) =>
  await withBillingWorkflow(
    databaseUrl,
    "saved-time-narratives",
    async (fixture) => await run(await seedNarratives(fixture)),
  );
