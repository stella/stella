import { Result } from "better-result";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  max,
  ne,
  or,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { compareCodeUnit } from "@stll/collation";
import { RATE_CARD_READ_PERMISSION } from "@stll/permissions";
import { Temporal } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import {
  rateEntries,
  rateTables,
  timeEntries,
  workspaces,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { rateEntryMoneyResponse } from "@/api/lib/billing/response-schemas";
import { canManageTimeEntry } from "@/api/lib/billing/time-entry-authorization";
import { userIdSchema, withDescription } from "@/api/lib/custom-schema";
import { readLeading } from "@/api/lib/db/read-bounded";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  type ValidatedOrgUserId,
  validateOrgUserId,
} from "@/api/lib/validated-org-user-id";

const recentMatterLimit = 50;
const colleagueLimit = 2;

type Candidate = {
  hourlyRate: number;
  currency: string;
  name: string;
  effectiveFrom: string;
  userId: string;
};

const suggestion = (
  { hourlyRate, currency, name }: Candidate,
  usual: boolean,
) => ({
  hourlyRate,
  currency,
  name,
  usual,
});

// Only the amount leaves the rate entry. The joined table supplies currency,
// the member supplies a display name and the vote supplies the usual flag.
type Entry = typeof rateEntries.$inferSelect;
type Amount = Omit<
  ReturnType<typeof suggestion>,
  "currency" | "name" | "usual"
>;
const internalColumns = [
  // The source row, matter, rate card and person are never identified.
  "id",
  "workspaceId",
  "rateTableId",
  "userId",
  // Eligibility and tie ordering, not part of the suggested price.
  "role",
  "activityCodeId",
  "effectiveFrom",
  "effectiveTo",
  // The suggestion carries no audit trail.
  "createdAt",
] as const satisfies readonly (keyof Entry)[];
type Internal = (typeof internalColumns)[number];
true satisfies UnprojectedColumns<Entry, Amount, Internal> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<Entry, Amount, Internal> extends never
  ? true
  : never;

const pickSuggestions = (rows: Candidate[], userId: ValidatedOrgUserId) => {
  const votes = new Map<string, { count: number; latest: Candidate }>();
  const colleagues = [];
  for (const row of rows) {
    if (row.userId !== userId) {
      colleagues.push(row);
      continue;
    }
    const key = row.currency + row.hourlyRate;
    const vote = votes.get(key);
    votes.set(key, {
      count: (vote?.count ?? 0) + 1,
      latest:
        vote && vote.latest.effectiveFrom > row.effectiveFrom
          ? vote.latest
          : row,
    });
  }
  const usual = [...votes.values()].toSorted(
    (a, b) =>
      b.count - a.count ||
      compareCodeUnit(b.latest.effectiveFrom, a.latest.effectiveFrom) ||
      compareCodeUnit(a.latest.currency, b.latest.currency) ||
      a.latest.hourlyRate - b.latest.hourlyRate,
  )[0]?.latest;
  const others = colleagues
    .filter(
      (row) =>
        row.hourlyRate !== usual?.hourlyRate || row.currency !== usual.currency,
    )
    .toSorted((a, b) => a.hourlyRate - b.hourlyRate)
    .slice(0, colleagueLimit);
  return [
    ...(usual ? [suggestion(usual, true)] : []),
    ...others.map((row) => suggestion(row, false)),
  ];
};

const readRateSuggestions = createSafeHandler(
  {
    effect: "read",
    moneyResponse: rateEntryMoneyResponse,
    contract: "patch",
    description:
      "Suggest up to three general hourly rates in integer minor units for an unpriced time entry. The person's usual rate across recent accessible matters comes first, then colleagues' rates in this matter.",
    permissions: RATE_CARD_READ_PERMISSION,
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "billing_admin",
      consumesServices: false,
    },
    access: "read",
    query: v.strictObject({
      userId: withDescription(
        userIdSchema,
        "Person whose work is being logged",
      ),
      date: v.pipe(
        v.string(),
        v.isoDate(),
        API_CALENDAR_DATE_CHECK,
        v.description("Date worked (ISO YYYY-MM-DD)"),
      ),
    }),
  },
  async function* ({
    safeDb,
    workspaceId,
    session,
    query,
    memberRole,
    user: currentUser,
  }) {
    const organizationId = session.activeOrganizationId;
    const { date } = query;
    const worked = Temporal.PlainDate.from(date);
    const items = yield* Result.await(
      safeDb(async (tx) => {
        const person = await validateOrgUserId(
          tx,
          brandPersistedUserId(query.userId),
          organizationId,
        );
        if (!person) {
          return [];
        }
        // Both arms need a visible destination, including when it has no table yet.
        const target = tx
          .select({ currency: rateTables.currency })
          .from(workspaces)
          .leftJoin(
            rateTables,
            and(
              eq(rateTables.workspaceId, workspaces.id),
              eq(rateTables.organizationId, organizationId),
              eq(rateTables.isDefault, true),
            ),
          )
          .where(
            and(
              eq(workspaces.id, workspaceId),
              eq(workspaces.organizationId, organizationId),
              eq(workspaces.status, WORKSPACE_STATUS.active),
            ),
          )
          .limit(1)
          .as("target");

        // Apply workspace visibility before counting distinct matters, never limit time rows.
        const recent = (count: number) =>
          tx
            .select({ id: workspaces.id })
            .from(timeEntries)
            .innerJoin(workspaces, eq(workspaces.id, timeEntries.workspaceId))
            .where(
              and(
                eq(timeEntries.organizationId, organizationId),
                eq(timeEntries.userId, person),
                worked.year > 1
                  ? gt(
                      timeEntries.dateWorked,
                      worked.subtract({ years: 1 }).toString(),
                    )
                  : undefined,
                lte(timeEntries.dateWorked, date),
                eq(timeEntries.billable, true),
                eq(workspaces.organizationId, organizationId),
                eq(workspaces.status, WORKSPACE_STATUS.active),
                ne(workspaces.id, workspaceId),
              ),
            )
            .groupBy(workspaces.id)
            .orderBy(desc(max(timeEntries.dateWorked)), workspaces.id)
            .limit(count);

        const rates = tx
          .select({
            workspaceId: rateTables.workspaceId,
            currency: rateTables.currency,
            hourlyRate: rateEntries.hourlyRate,
            effectiveFrom: rateEntries.effectiveFrom,
            userId: user.id,
            name: user.name,
          })
          .from(rateTables)
          .crossJoin(target)
          .innerJoin(
            rateEntries,
            and(
              eq(rateEntries.rateTableId, rateTables.id),
              eq(rateEntries.workspaceId, rateTables.workspaceId),
            ),
          )
          .innerJoin(
            member,
            and(
              eq(member.organizationId, organizationId),
              eq(member.userId, rateEntries.userId),
            ),
          )
          .innerJoin(user, eq(user.id, member.userId))
          .where(
            and(
              eq(rateTables.organizationId, organizationId),
              eq(rateTables.scope, "matter"),
              eq(rateTables.isDefault, true),
              or(
                isNull(target.currency),
                eq(rateTables.currency, target.currency),
              ),
              isNull(rateEntries.activityCodeId),
              isNull(rateEntries.role),
              lte(rateEntries.effectiveFrom, date),
              or(
                isNull(rateEntries.effectiveTo),
                gte(rateEntries.effectiveTo, date),
              ),
            ),
          )
          .as("rates");
        const own = (count: number) =>
          tx
            .selectDistinctOn([rates.workspaceId])
            .from(rates)
            .where(
              and(
                eq(rates.userId, person),
                inArray(rates.workspaceId, recent(count)),
              ),
            )
            .orderBy(rates.workspaceId, desc(rates.effectiveFrom))
            .limit(count);
        // Keep one spare distinct amount in case the usual rate is also used here.
        const others = tx
          .selectDistinctOn([rates.hourlyRate])
          .from(rates)
          .where(
            and(eq(rates.workspaceId, workspaceId), ne(rates.userId, person)),
          )
          .orderBy(rates.hourlyRate, desc(rates.effectiveFrom), rates.userId);
        // A rate-card reader can see this matter's rates. Only include the
        // history query when the credential can also read this person's time.
        const historyAllowed =
          hasMemberPermission(memberRole, { timeEntry: ["read"] }) &&
          canManageTimeEntry({
            memberRole,
            currentUserId: currentUser.id,
            entryUserId: person,
          });
        // Each limit defines a ranking, not a page or a truncated export.
        const rows = await readLeading<Candidate>(async (otherCount) => {
          const colleagues = others.limit(otherCount);
          return historyAllowed
            ? await readLeading<Candidate>(
                (count) => unionAll(own(count), colleagues),
                recentMatterLimit,
              )
            : await colleagues;
        }, colleagueLimit + 1);
        return pickSuggestions(rows, person);
      }),
    );
    return Result.ok({ items });
  },
);

export default readRateSuggestions;
