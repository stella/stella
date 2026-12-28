import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  chatMessages,
  chatThreads,
  timeEntrySuggestions,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import decideSuggestion from "@/api/handlers/time-entries/suggestions/decisions/create";
import listSuggestions from "@/api/handlers/time-entries/suggestions/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  billingActors,
  expectNoChange,
  expectRefusals,
  NOT_FOUND,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  dayOf,
  timeDays,
  WORK_DAY,
} from "@/api/tests/helpers/time-day-workflow";

testRlsWriteWorkflow(
  decideSuggestion,
  "accepting a suggestion records the time once on the lawyer's own day and takes it off the list, and a colleague cannot accept it for them",
  async (verify, fixture) => {
    const notPending = {
      code: 409,
      response: {
        message: "Suggestion is no longer pending",
        hint:
          "The suggestion was already accepted or dismissed, or the day's activity " +
          "regrouped it. Call time-entries.suggestions.list for the day again and " +
          "use a fingerprint from that response.",
      },
    };
    const actors = await billingActors(fixture);
    const { people, request, ids, testDb } = actors;
    const { day, entryEvents } = timeDays(actors);
    const threadId = createSafeId<"chatThread">();
    const { userId } = people.lawyer;
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId,
      workspaceId: ids.wsA1,
      title: "Lease negotiation",
    });
    await testDb.insert(chatMessages).values(
      ["09:00:00", "14:00:00"].map((time) => ({
        id: createSafeId<"chatMessage">(),
        threadId,
        workspaceId: ids.wsA1,
        userId,
        role: "user" as const,
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text" as const, content: "Check the lease term" }],
        }),
        createdAt: new Date(`${WORK_DAY}T${time}Z`),
      })),
    );
    const pending = async () => {
      const { items } = await shownBy(
        listSuggestions,
        v.object({ items: v.array(v.object({ fingerprint: v.string() })) }),
        request(listSuggestions, {
          by: "lawyer",
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/time-entries/:workspaceId/suggestions",
          params: { workspaceId: ids.wsA1 },
          query: { date: WORK_DAY, timezoneId: "UTC" },
        }),
      );
      return items.map((item) => item.fingerprint);
    };
    const [fingerprint = panic("No suggestion"), ...others] = await pending();
    const work = { durationMinutes: 12, narrative: "Lease term advice" };
    const input = (
      by: "lawyer" | "intern",
      granted: { features?: readonly [] } = {},
    ) =>
      request(decideSuggestion, {
        by,
        ...granted,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/time-entries/:workspaceId/suggestions/decisions",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(decideSuggestion.config.body, {
          fingerprint,
          date: WORK_DAY,
          timezoneId: "UTC",
          decision: { type: "accept", ...work, billable: false },
        }),
      });
    const read = async () => ({
      pending: await pending(),
      own: await day("lawyer"),
      colleague: await day("intern"),
      events: await entryEvents(),
    });
    await expectRefusals(decideSuggestion, read, [
      { input: input("lawyer", { features: [] }), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: {
        pending: [fingerprint, ...others],
        own: dayOf(),
        colleague: dayOf(),
        events: new Set(),
      },
      refused: input("intern"),
      refusal: notPending,
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [ids.timeEntryA1],
      createdResponse: {
        idKey: "timeEntryId",
        expected: (timeEntryId) => ({
          fingerprint,
          status: "accepted",
          timeEntryId,
        }),
      },
      created: (id) => ({
        pending: others,
        own: dayOf({
          id,
          workspaceId: ids.wsA1,
          activityGroup: "client",
          ...work,
          billable: false,
          status: "draft",
          source: "suggested",
        }),
        colleague: dayOf(),
        events: new Set([
          {
            userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
            resourceId: id,
          },
        ]),
      }),
    });
    const [stored] = await testDb
      .select({ timeEntryId: timeEntrySuggestions.timeEntryId })
      .from(timeEntrySuggestions)
      .where(eq(timeEntrySuggestions.fingerprint, fingerprint));
    await expectNoChange(decideSuggestion, read, {
      input: input("lawyer"),
      value: { fingerprint, status: "accepted", ...stored },
    });
  },
);
