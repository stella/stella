import { Result } from "better-result";
import * as v from "valibot";

import {
  TIME_ENTRY_ACTIVITY_GROUP,
  TIME_ENTRY_SOURCE,
} from "@stll/api-contract";
import { apiDateSchema } from "@stll/api-contract/api-date";
import { TIME_ENTRY_NARRATIVE_MAX_LENGTH } from "@stll/api-contract/billing";

import { BILLING_STATUS } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { lockTimePolicy, readTimePolicy } from "@/api/lib/billing-time";
import { narrativeLanguageSchema } from "@/api/lib/billing/narrative-language";
import { canApproveTimeEntries } from "@/api/lib/billing/time-entry-authorization";
import {
  insertPreparedInternalTimeEntry,
  lockInternalTimeEntryCapacity,
  prepareInternalTimeEntryInsert,
} from "@/api/lib/billing/time-entry-insert";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";

const createInternalTimeEntry = createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Record internal work for yourself in the active organization without a matter. Requires work date (YYYY-MM-DD), IANA timezoneId, positive whole durationMinutes, and narrative. Internal work has no billable value; monthly locks, edit windows, and narrative policy still apply. Returns the entry id and activityGroup. Internal entries await administrator approval when no approver is assigned.",
    permissions: { timeEntry: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    access: "write",
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: v.strictObject({
      dateWorked: apiDateSchema,
      timezoneId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
      durationMinutes: v.pipe(v.number(), v.integer(), v.minValue(1)),
      narrative: v.pipe(
        v.string(),
        v.maxLength(TIME_ENTRY_NARRATIVE_MAX_LENGTH),
      ),
      narrativeLanguage: v.optional(narrativeLanguageSchema),
    }),
  },
  async function* ({
    safeDb,
    session,
    user,
    memberRole,
    body,
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const outcome = yield* Result.await(
      safeDb(
        async (tx) =>
          await Result.gen(async function* () {
            const policy = await lockTimePolicy(tx, organizationId);
            const prepared = yield* prepareInternalTimeEntryInsert({
              policy,
              canApprove: canApproveTimeEntries(memberRole),
              body,
            });
            yield* Result.await(
              lockInternalTimeEntryCapacity({
                tx,
                organizationId,
                userId: user.id,
              }),
            );
            const entry = await insertPreparedInternalTimeEntry({
              tx,
              organizationId,
              userId: user.id,
              prepared,
              recordAuditEvent,
              source: TIME_ENTRY_SOURCE.MANUAL,
              status: BILLING_STATUS.DRAFT,
            });
            return Result.ok({
              id: entry.id,
              activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
            } as const);
          }),
      ),
    );
    return outcome;
  },
  {
    // Who approves time may record it outside the policy: the role of now counts.
    authorize: authorizeOrganizationReplayWith(
      async ({ body, memberRole, safeDb, session }) =>
        await Result.gen(async function* () {
          const policy = yield* Result.await(
            readTimePolicy({
              safeDb,
              organizationId: session.activeOrganizationId,
            }),
          );
          return Result.ok(
            yield* prepareInternalTimeEntryInsert({
              policy,
              canApprove: canApproveTimeEntries(memberRole),
              body,
            }),
          );
        }),
    ),
  },
);
export default createInternalTimeEntry;
