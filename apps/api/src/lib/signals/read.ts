import { panic, Result } from "better-result";
import { and, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  SIGNAL_KIND,
  SIGNAL_STATUS,
  SIGNAL_VIEW,
} from "@stll/api-contract/signals";
import type {
  SignalOrigin,
  SignalSeverity,
  SignalView,
} from "@stll/api-contract/signals";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import { agentSkills, signals, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { canManageSkill } from "@/api/lib/agent-skills/access";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedSignalId } from "@/api/lib/safe-id-boundaries";

/** Unscoped signals are visible, and triageable, only with this permission. */
export const canTriageSignals = (memberRole: AuthorizedMemberRole): boolean =>
  hasMemberPermission(memberRole, { signal: ["triage"] });

/** A law signal follows live skill management rights, including on the
 * first page, cursor lookups, badge counts and transition proofs. */
export const signalVisibilityCondition = (
  memberRole: AuthorizedMemberRole,
  // A caller already joined to workspaces under the same row policies
  // can reuse that visible ID instead of performing a second workspace read.
  joined?: { visibleWorkspaceId: SQL },
): SQL => {
  const scopedVisible = joined
    ? sql`${joined.visibleWorkspaceId} = ${signals.workspaceId}`
    : sql`exists (select 1 from ${workspaces} w where w.id = ${signals.workspaceId})`;
  const ordinary = canTriageSignals(memberRole)
    ? sql`(${isNull(signals.workspaceId)} or ${scopedVisible})`
    : scopedVisible;
  return sql`CASE WHEN ${signals.kind} = ${SIGNAL_KIND.LAW_CHANGE} THEN EXISTS (
    SELECT 1 FROM ${agentSkills}
    WHERE ${agentSkills.organizationId} = ${signals.organizationId}
      AND ${agentSkills.id} = (${signals.evidence}->>'skillId')::uuid
      AND ${canManageSkill({ type: "query", memberRole, spends: "update" })}
  ) ELSE ${ordinary} END`;
};

const viewCondition = (view: SignalView, now: Date): SQL | undefined => {
  switch (view) {
    case SIGNAL_VIEW.OPEN:
      return or(
        eq(signals.status, SIGNAL_STATUS.NEW),
        and(
          eq(signals.status, SIGNAL_STATUS.SNOOZED),
          lte(signals.snoozedUntil, now),
        ),
      );
    case SIGNAL_VIEW.SNOOZED:
      return and(
        eq(signals.status, SIGNAL_STATUS.SNOOZED),
        sql`${signals.snoozedUntil} > ${now}`,
      );
    case SIGNAL_VIEW.RESOLVED:
      return or(
        eq(signals.status, SIGNAL_STATUS.ACCEPTED),
        eq(signals.status, SIGNAL_STATUS.DISMISSED),
      );
    default: {
      view satisfies never;
      return panic(`Unhandled view: ${String(view)}`);
    }
  }
};

type SignalListAccessOptions = {
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
  view: SignalView;
  now: Date;
};

/**
 * The access and lifecycle predicate every signal list shares: the caller's
 * organization, the visibility rule, and the requested view. The Inbox
 * window composes the same conditions into its union, so a signal is listed
 * there exactly when this endpoint would list it.
 */
export const signalListConditions = ({
  organizationId,
  memberRole,
  view,
  now,
}: SignalListAccessOptions): SQL =>
  and(
    eq(signals.organizationId, organizationId),
    signalVisibilityCondition(memberRole),
    viewCondition(view, now),
  ) ?? panic("Signal list conditions compiled to nothing");

const decodeSignalCursor = (cursor: string): SafeId<"signal"> | null => {
  const parts = decodePaginationCursor(cursor);
  if (!parts || parts.length !== 1) {
    return null;
  }
  const [rawId] = parts;
  if (!isUuidPaginationCursorPart(rawId)) {
    return null;
  }
  return brandPersistedSignalId(rawId);
};

const signalColumns = {
  id: signals.id,
  workspaceId: signals.workspaceId,
  workspaceName: workspaces.name,
  workspaceColor: workspaces.color,
  kind: signals.kind,
  origin: signals.origin,
  scoutKey: signals.scoutKey,
  severity: signals.severity,
  confidence: signals.confidence,
  title: signals.title,
  summary: signals.summary,
  subject: signals.subject,
  evidence: signals.evidence,
  suggestions: signals.suggestions,
  status: signals.status,
  snoozedUntil: signals.snoozedUntil,
  assigneeUserId: signals.assigneeUserId,
  assigneeUserName: sql<
    string | null
  >`coalesce(nullif(trim(${user.name}), ''), ${user.email})`,
  assigneeUserImage: user.image,
  createdByUserId: signals.createdByUserId,
  dismissReason: signals.dismissReason,
  acceptedResult: signals.acceptedResult,
  resolvedAt: signals.resolvedAt,
  createdAt: signals.createdAt,
  updatedAt: signals.updatedAt,
};

/** The signal row with its matter and assignee display, one join each. */
const selectSignals = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) =>
  tx
    .select(signalColumns)
    .from(signals)
    .leftJoin(workspaces, eq(workspaces.id, signals.workspaceId))
    .leftJoin(
      member,
      and(
        eq(member.userId, signals.assigneeUserId),
        eq(member.organizationId, organizationId),
      ),
    )
    .leftJoin(user, eq(user.id, member.userId));

type SignalRow = Awaited<ReturnType<typeof selectSignals>>[number];

export const serializeSignal = (row: SignalRow) => {
  const { snoozedUntil, resolvedAt, createdAt, updatedAt, ...signal } = row;
  return {
    ...signal,
    snoozedUntil: snoozedUntil?.toISOString() ?? null,
    resolvedAt: resolvedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
};

type ListSignalsProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  /** Already validated through `getWorkspaceAccess`; null = no filter. */
  workspaceFilter: SafeId<"workspace"> | null;
  query: {
    view?: SignalView;
    origin?: SignalOrigin;
    severity?: SignalSeverity;
    assignedToMe?: boolean;
    limit?: number;
    cursor?: string;
  };
};

export const listSignalsHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  memberRole,
  workspaceFilter,
  query,
}: ListSignalsProps) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.signalsPageSizeDefault,
  );
  const now = new Date();
  const conditions: (SQL | undefined)[] = [
    signalListConditions({
      organizationId,
      memberRole,
      view: query.view ?? SIGNAL_VIEW.OPEN,
      now,
    }),
  ];
  if (workspaceFilter) {
    conditions.push(eq(signals.workspaceId, workspaceFilter));
  }
  if (query.origin) {
    conditions.push(eq(signals.origin, query.origin));
  }
  if (query.severity) {
    conditions.push(eq(signals.severity, query.severity));
  }
  if (query.assignedToMe) {
    conditions.push(eq(signals.assigneeUserId, userId));
  }

  if (query.cursor) {
    const cursor = decodeSignalCursor(query.cursor);
    if (!cursor) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }
    const boundaryRows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({ id: signals.id })
          .from(signals)
          .where(
            and(
              eq(signals.id, cursor),
              eq(signals.organizationId, organizationId),
              signalVisibilityCondition(memberRole),
            ),
          )
          .limit(1),
      ),
    );
    const boundary = boundaryRows.at(0);
    if (!boundary) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }
    conditions.push(
      sql`(${signals.createdAt}, ${signals.id}) < (
        (SELECT cursor_boundary.created_at
          FROM signals cursor_boundary
          WHERE cursor_boundary.id = ${boundary.id}),
        ${boundary.id}
      )`,
    );
  }

  const rows = yield* Result.await(
    safeDb((tx) =>
      selectSignals(tx, organizationId)
        .where(allOf(conditions))
        .orderBy(desc(signals.createdAt), desc(signals.id))
        .limit(limit + 1),
    ),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => encodePaginationCursor([item.id]),
  });
  return Result.ok({ ...page, items: page.items.map(serializeSignal) });
};

type SelectVisibleSignalOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
  signalId: SafeId<"signal">;
};

export const selectVisibleSignalInTransaction = ({
  tx,
  organizationId,
  memberRole,
  signalId,
}: SelectVisibleSignalOptions) =>
  selectSignals(tx, organizationId)
    .where(
      and(
        eq(signals.id, signalId),
        eq(signals.organizationId, organizationId),
        signalVisibilityCondition(memberRole),
      ),
    )
    .limit(1);

type GetSignalProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
  signalId: SafeId<"signal">;
};

/**
 * Loads one visible signal or 404s; shared by get and every transition.
 * @yields the safeDb read
 */
export const loadVisibleSignal = async function* ({
  safeDb,
  organizationId,
  memberRole,
  signalId,
}: GetSignalProps) {
  const rows = yield* Result.await(
    safeDb((tx) =>
      selectVisibleSignalInTransaction({
        tx,
        organizationId,
        memberRole,
        signalId,
      }),
    ),
  );
  const row = rows.at(0);
  if (!row) {
    return Result.err(
      new HandlerError({ status: 404, message: "Signal not found" }),
    );
  }
  return Result.ok(row);
};

type ListVisibleSignalsByIdsOptions = {
  safeDb: SafeDb;
  access: SignalListAccessOptions;
  signalIds: readonly SafeId<"signal">[];
};

/**
 * Hydrates a page of signal ids chosen by another query (the Inbox window),
 * re-applying the list's access and view predicate rather than trusting the
 * ids. Rows come back unordered; the caller owns the order.
 */
export const listVisibleSignalsByIds = async ({
  safeDb,
  access,
  signalIds,
}: ListVisibleSignalsByIdsOptions) => {
  const rows = await safeDb((tx) =>
    selectSignals(tx, access.organizationId).where(
      and(inArray(signals.id, [...signalIds]), signalListConditions(access)),
    ),
  );
  return Result.isError(rows)
    ? Result.err(rows.error)
    : Result.ok(rows.value.map(serializeSignal));
};
