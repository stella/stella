import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";
import { Temporal } from "@stll/time";

import {
  entities,
  rateEntries,
  rateTables,
  timeEntries,
} from "@/api/db/schema";
import createTimeEntry from "@/api/handlers/time-entries/create";
import readTimeEntry from "@/api/handlers/time-entries/get";
import listTimeEntries from "@/api/handlers/time-entries/list";
import updateTimeEntry from "@/api/handlers/time-entries/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { isRecord } from "@/api/lib/type-guards";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createTimeEntry,
  "correcting the work date records the task, rate effective that day, and rounded minutes once across a replay",
  async (verify, databaseUrl) => {
    await withTimeEntryWorkflow(
      databaseUrl,
      async ({
        db,
        workspaceId,
        organizationId,
        draft,
        userId,
        memberId,
        read,
        entryId,
        neighborId,
        context,
      }) => {
        const workItemId = createSafeId<"entity">();
        await db.insert(entities).values({
          workspaceId,
          id: workItemId,
          name: "Review lease",
          kind: "task",
        });
        const rateTableId = createSafeId<"rateTable">();
        await db.insert(rateTables).values({
          id: rateTableId,
          organizationId,
          workspaceId,
          name: "Matter rates",
          scope: "matter",
          isDefault: true,
          currency: "EUR",
        });
        const dateWorked = "2026-01-02";
        const hourlyRate = cents(18_000);
        const memberRate = cents(15_000);
        const rate = { workspaceId, userId, rateTableId };
        await db.insert(rateEntries).values([
          {
            ...rate,
            id: createSafeId<"rateEntry">(),
            effectiveFrom: dateWorked,
            hourlyRate,
          },
          {
            ...rate,
            id: createSafeId<"rateEntry">(),
            effectiveFrom: "2026-01-03",
            hourlyRate: cents(21_000),
          },
        ]);
        const work = {
          workItemId,
          timezoneId: "Europe/Prague",
          durationMinutes: 37,
          narrative: "Reviewed lease terms",
          narrativeLanguage: "en",
          taskCode: "L110",
          activityCode: "A104",
        };
        const input = ({ day, key }: { day: string; key: string }) => {
          const attempt = context("PUT", "owner");
          attempt.request.headers.set("Idempotency-Key", key);
          return createTestHandlerContext<
            Parameters<typeof createTimeEntry.handler>[0]
          >({
            ...attempt,
            body: v.parse(createTimeEntry.config.body, {
              ...work,
              dateWorked: day,
            }),
          });
        };
        const rateRequired = {
          code: TIME_ENTRY_RATE_REQUIRED_CODE,
          message: "Billable time entries need an effective rate",
          hint: "Add an effective matter rate for this person and date, or set billable to false.",
        };
        const entries = { [entryId]: draft, [neighborId]: draft };
        await verify({
          read,
          before: { entries, events: [] },
          refused: input({ day: "2026-01-01", key: "initial-time-entry" }),
          refusal: {
            code: 400,
            response: rateRequired,
          },
          retry: () => input({ day: dateWorked, key: "corrected-time-entry" }),
          replay: "stored-response",
          seededIds: Object.keys(entries),
          created: (id) => ({
            entries: {
              ...entries,
              [id]: {
                ...draft,
                ...work,
                dateWorked,
                billedMinutes: 42,
                rateAtEntry: hourlyRate,
                currency: "EUR",
              },
            },
            events: [{ action: AUDIT_ACTION.CREATE, resourceId: id, userId }],
          }),
        });

        const createAsMember = async () =>
          await createTimeEntry.handler(
            createTestHandlerContext<
              Parameters<typeof createTimeEntry.handler>[0]
            >({
              ...context("PUT", "member"),
              body: v.parse(createTimeEntry.config.body, {
                dateWorked: Temporal.Now.plainDateISO("UTC").toString(),
                timezoneId: "UTC",
                durationMinutes: 30,
                narrative: "Drafted comments",
              }),
            }),
          );
        const readMemberEntries = async () =>
          await db
            .select({
              id: timeEntries.id,
              billable: timeEntries.billable,
              durationMinutes: timeEntries.durationMinutes,
              rateAtEntry: timeEntries.rateAtEntry,
              currency: timeEntries.currency,
            })
            .from(timeEntries)
            .where(
              and(
                eq(timeEntries.workspaceId, workspaceId),
                eq(timeEntries.userId, memberId),
              ),
            );

        // Only the owner has a rate so far: the member's billable time is
        // refused and nothing is saved.
        deepStrictEqual(unwrapStatus(await createAsMember()), {
          code: 400,
          value: rateRequired,
        });
        deepStrictEqual(await readMemberEntries(), []);

        // Once they have one, the server prices their time and no answer to
        // them carries the rate.
        await db.insert(rateEntries).values({
          ...rate,
          userId: memberId,
          id: createSafeId<"rateEntry">(),
          effectiveFrom: dateWorked,
          hourlyRate: memberRate,
        });
        const createdAnswer = await createAsMember();
        const saved = await readMemberEntries();
        const id = saved.at(0)?.id ?? panic("The member's time was not saved");
        const stored = {
          id,
          billable: true,
          durationMinutes: 30,
          rateAtEntry: memberRate,
          currency: "EUR",
        };
        deepStrictEqual(saved, [stored]);
        deepStrictEqual(unwrapStatus(createdAnswer).value, { id });

        const editedAnswer = await updateTimeEntry.handler(
          createTestHandlerContext<
            Parameters<typeof updateTimeEntry.handler>[0]
          >({
            ...context("PATCH", "member"),
            body: { id, durationMinutes: 60 },
          }),
        );
        deepStrictEqual(unwrapStatus(editedAnswer).value, { id });
        deepStrictEqual(await readMemberEntries(), [
          { ...stored, durationMinutes: 60 },
        ]);

        const shown: unknown = unwrapStatus(
          await readTimeEntry.handler(
            createTestHandlerContext<
              Parameters<typeof readTimeEntry.handler>[0]
            >({
              ...context("GET", "member"),
              params: { workspaceId, id },
            }),
          ),
        ).value;
        const listed: unknown = unwrapStatus(
          await listTimeEntries.handler(
            createTestHandlerContext<
              Parameters<typeof listTimeEntries.handler>[0]
            >({
              ...context("GET", "member"),
              query: {},
            }),
          ),
        ).value;
        ok(isRecord(listed) && Array.isArray(listed["items"]));
        deepStrictEqual(listed["items"].length, 1);
        for (const answer of [shown, listed["items"].at(0)]) {
          ok(isRecord(answer));
          deepStrictEqual(
            {
              id: answer["id"],
              billable: answer["billable"],
              rateAtEntry: answer["rateAtEntry"],
            },
            { id, billable: true, rateAtEntry: null },
          );
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
