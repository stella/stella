import { panic, Result } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import {
  dayEntryNarrativePreview,
  DESKTOP_DAY_ENTRIES_LIMIT,
  DESKTOP_DAY_ENTRIES_TOO_MANY_CODE,
  DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH,
  desktopDayEntriesQuerySchema,
  desktopDayEntriesResponseSchema,
} from "@stll/api-contract/desktop-time-entries";

import { timeEntries, workspaces } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import {
  ownTimeEntriesScope,
  timeEntryMatterJoin,
} from "@/api/lib/billing/own-time-entries";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { hasMemberPermission } from "@/api/lib/permission-authorization";

import { authorizeDesktopTimeEntries } from "./authorize";

/** A run of what JavaScript's `\s` matches, which the preview collapses to
 * one space, spelled out: Postgres's `\s` lacks the Unicode spaces and
 * follows the database's locale. */
const PREVIEW_WHITESPACE =
  "[ \\t\\n\\v\\f\\r\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+";

/**
 * The member's own client time on one work date, so a review on one computer
 * can reconcile its day with the timesheet and say what is already recorded
 * on a matter from another computer or the web. It reads entries as they
 * stand and returns no time of day.
 */
export const createDesktopDayEntriesEndpoint = (
  authorizeAccount: typeof authorizeDesktopAccount = authorizeDesktopAccount,
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "unverified",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "auth_plumbing" },
      cache: { kind: "none" },
      query: desktopDayEntriesQuerySchema,
      response: safePublicHandlerResponseSchemasWithStatusText(
        desktopDayEntriesResponseSchema,
      ),
    },
    async function* ({ request, query: { date } }) {
      const account = yield* Result.await(
        authorizeDesktopTimeEntries(request, authorizeAccount),
      );
      if (!hasMemberPermission(account.memberRole, { timeEntry: ["read"] })) {
        return Result.err(
          new HandlerError({
            status: 403,
            message: "Time entries are not readable",
          }),
        );
      }
      const read = yield* Result.await(
        account.safeDb(async (tx) =>
          readBounded(
            tx
              .select({
                id: timeEntries.id,
                matterId: workspaces.id,
                matterName: workspaces.name,
                matterReference: workspaces.reference,
                // Whitespace collapsed as the preview collapses it, the preview
                // never needs more than its own length plus one character to
                // know it was cut; one more, as a cut can end on a space the
                // preview trims.
                narrative: sql<string>`left(btrim(regexp_replace(${timeEntries.narrative}, ${PREVIEW_WHITESPACE}, ' ', 'g')), ${DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH + 2})`,
                durationMinutes: timeEntries.durationMinutes,
                billedMinutes: timeEntries.billedMinutes,
                billable: timeEntries.billable,
                noCharge: timeEntries.noCharge,
                splitFrom: timeEntries.splitGroupId,
              })
              .from(timeEntries)
              .innerJoin(workspaces, timeEntryMatterJoin())
              .where(
                and(
                  ownTimeEntriesScope({
                    organizationId: account.organizationId,
                    userId: account.userId,
                    date,
                    endDate: date,
                  }),
                  eq(
                    timeEntries.activityGroup,
                    TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
                  ),
                ),
              )
              .orderBy(asc(timeEntries.id)),
            DESKTOP_DAY_ENTRIES_LIMIT,
          ),
        ),
      );
      switch (read.type) {
        case "overflow":
          return Result.err(
            new HandlerError({
              status: 422,
              code: DESKTOP_DAY_ENTRIES_TOO_MANY_CODE,
              message: `More than ${read.cap} time entries on this date`,
            }),
          );
        case "complete":
          return Result.ok({
            entries: read.rows.map((row) => ({
              id: String(row.id),
              matterId: String(row.matterId),
              matterName: row.matterName,
              matterReference: row.matterReference,
              narrative: dayEntryNarrativePreview(row.narrative),
              durationMinutes: row.durationMinutes,
              billedMinutes:
                row.billable && !row.noCharge ? row.billedMinutes : 0,
              splitFrom: row.splitFrom === null ? null : String(row.splitFrom),
            })),
          });
        default:
          read satisfies never;
          return panic("Unknown bounded read result");
      }
    },
  );

export default createDesktopDayEntriesEndpoint();
