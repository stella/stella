import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entities, organizationSettings, timeEntries } from "@/api/db/schema";
import listEntries from "@/api/handlers/time-entries/list";
import splitEntry from "@/api/handlers/time-entries/split";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { timeDays, WORK_DAY } from "@/api/tests/helpers/time-day-workflow";

testRlsWriteWorkflow(
  splitEntry,
  "an hour of which half is billed, split across two documents, keeps its person, price and every logged and billed minute, the original is gone, and a second split finds nothing",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request, ids, testDb } = actors;
    const { draft, entryEvents } = timeDays(actors);
    const annex = createSafeId<"entity">();
    await testDb.insert(entities).values({
      id: annex,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Annex",
    });
    await testDb
      .update(organizationSettings)
      .set({ timeMinimumUnitMinutes: 6 })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    const original = await draft("lawyer");
    await testDb
      .update(timeEntries)
      .set({ billedMinutes: 30 })
      .where(eq(timeEntries.id, original.id));
    const kept = await draft("lawyer", { narrative: "Client call" });
    const input = (by: keyof typeof people, percentage = 70) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(splitEntry, {
        by,
        matter,
        method: "POST",
        route: "/v1/time-entries/:workspaceId/split",
        params: { workspaceId: matter },
        body: v.parse(splitEntry.config.body, {
          id: original.id,
          splits: [
            { workItemId: ids.entityA1, percentage },
            { workItemId: annex, percentage: 30 },
          ],
        }),
      });
    };
    const read = async () => {
      const { items } = await shownBy(
        listEntries,
        v.object({
          items: v.array(
            v.object({
              id: v.string(),
              userId: v.string(),
              workItemId: v.nullable(v.string()),
              durationMinutes: v.number(),
              billedMinutes: v.number(),
              rateAtEntry: v.nullable(v.number()),
              currency: v.string(),
              narrative: v.string(),
              status: v.string(),
            }),
          ),
        }),
        request(listEntries, {
          by: "owner",
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/time-entries/:workspaceId",
          params: { workspaceId: ids.wsA1 },
          query: { dateFrom: WORK_DAY },
        }),
      );
      return { entries: new Set(items), events: await entryEvents() };
    };
    const listed = (entry: typeof original) => ({
      id: String(entry.id),
      userId: people.lawyer.userId,
      workItemId: ids.entityA1,
      durationMinutes: 60,
      billedMinutes: entry.id === original.id ? 30 : 60,
      rateAtEntry: 200,
      currency: "USD",
      narrative: entry.narrative,
      status: "draft",
    });
    const part = (
      id: string,
      workItemId: typeof annex,
      durationMinutes: number,
      billedMinutes: number,
    ) => ({
      ...listed(original),
      id,
      workItemId,
      durationMinutes,
      billedMinutes,
    });
    const event = (action: string, resourceId: string) => ({
      userId: people.owner.userId,
      action,
      resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
      resourceId,
    });
    const missing = {
      code: 404,
      response: { message: "Time entry not found" },
    };
    await expectRefusals(splitEntry, read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: {
        entries: new Set([listed(original), listed(kept)]),
        events: new Set(),
      },
      refused: input("owner", 60),
      refusal: {
        code: 400,
        response: { message: "Split percentages must total 100" },
      },
      retry: input("owner"),
      seededIds: [original.id, kept.id],
      createdPair: {
        list: "entryIds",
        beside: { splitGroupId: original.id },
        state: (first, second) => ({
          entries: new Set([
            listed(kept),
            part(first, ids.entityA1, 42, 21),
            part(second, annex, 18, 9),
          ]),
          events: new Set([
            event(AUDIT_ACTION.DELETE, original.id),
            event(AUDIT_ACTION.CREATE, first),
            event(AUDIT_ACTION.CREATE, second),
          ]),
        }),
      },
    });
    await expectRefusals(splitEntry, read, [
      { input: input("owner"), refusal: missing },
    ]);
  },
);
