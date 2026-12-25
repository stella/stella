import * as v from "valibot";

import { savedTimeNarratives } from "@/api/db/schema";
import listNarratives from "@/api/handlers/saved-time-narratives/list";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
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
