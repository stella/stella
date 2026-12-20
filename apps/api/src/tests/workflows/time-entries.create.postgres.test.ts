import * as v from "valibot";

import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";

import { entities, rateEntries, rateTables } from "@/api/db/schema";
import createTimeEntry from "@/api/handlers/time-entries/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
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
        const entries = { [entryId]: draft, [neighborId]: draft };
        await verify({
          read,
          before: { entries, events: [] },
          refused: input({ day: "2026-01-01", key: "initial-time-entry" }),
          refusal: {
            code: 400,
            response: {
              code: TIME_ENTRY_RATE_REQUIRED_CODE,
              message: "Billable time entries need an effective rate",
              hint: "Add an effective matter rate for this person and date, or set billable to false.",
            },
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
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
