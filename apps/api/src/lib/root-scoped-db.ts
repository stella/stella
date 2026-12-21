import { panic } from "better-result";
import { and, inArray, ne } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { rlsDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { workspaces } from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createOrganizationBackgroundDb,
  createSafeDb,
  createScopedDb,
  createTenantlessDb,
} from "@/api/db/scoped";
import type { CurrentMembershipScope, RlsDatabase } from "@/api/db/scoped";
import type { SafeId, SafeIdType } from "@/api/lib/branded-types";
import type { OrganizationReferenceTransaction } from "@/api/lib/db/aggregate-lock";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandValidatedWorkflowActorKey,
} from "@/api/lib/safe-id-boundaries";

/** Module-private, so the handle types below are constructible only here. */
declare const MEMBERSHIP_SCOPE: unique symbol;
declare const EXPLICIT_PIN: unique symbol;

type MembershipScope = { readonly [MEMBERSHIP_SCOPE]: true };
type ExplicitPin = { readonly [EXPLICIT_PIN]: true };

/** A handle whose workspace reach is the user's membership as it stands when
 *  each transaction runs, with no stored workspace ids added. */
export type MembershipScopedDb = ScopedDb & MembershipScope;
/** The `Result` form of `MembershipScopedDb`. */
export type MembershipSafeDb = SafeDb & MembershipScope;

/** A run's handle pinned to the workspace proved when it was queued; the
 *  workspace stays reachable through it without a current membership. */
type PinnedScopedDb = ScopedDb & ExplicitPin;
/** The `Result` form of `PinnedScopedDb`. */
type PinnedSafeDb = SafeDb & ExplicitPin;

/**
 * A background handle whose every transaction holds its organization's row
 * before any other lock. Any other `ScopedDb` is refused where this is asked
 * for; this one is accepted wherever a `ScopedDb` is.
 */
export type OrganizationBackgroundDb =
  ScopedDb<OrganizationReferenceTransaction>;

/**
 * What a reader of documents, files, or fields takes: any handle except a
 * run's pinned one. A request passes its own membership scope; a queued run
 * passes its `inputSafeDb`, never its `writeSafeDb`.
 */
export type ContentReadDb = SafeDb & { readonly [EXPLICIT_PIN]?: never };

type RootScopedDbOptions = {
  organizationId: SafeId<"organization">;
} & (
  | { workspaceIds: SafeId<"workspace">[]; userId: SafeId<"user"> | null }
  | { workspaceScope: CurrentMembershipScope; userId: SafeId<"user"> }
);

/** The one place a caller that names no database gets the process's own. */
const databaseOrRoot = (database: RlsDatabase<Transaction> = rlsDb) => database;

export const createRootScopedDb = (
  options: RootScopedDbOptions,
  database?: RlsDatabase<Transaction>,
): ScopedDb => {
  // This helper exists only because some modules are not allowed
  // to import the RLS database handle directly.
  if ("workspaceScope" in options) {
    return createScopedDb(
      databaseOrRoot(database),
      options.workspaceScope,
      options.organizationId,
      options.userId,
    );
  }
  return createScopedDb(
    databaseOrRoot(database),
    options.workspaceIds,
    options.organizationId,
    options.userId,
  );
};

type PinnedOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user"> | null;
  workspaceIds: SafeId<"workspace">[];
};

type MembershipOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const NO_STORED_WORKSPACES = {
  type: WORKSPACE_ACCESS_MODE.membership,
  serverValidatedWorkspaceIds: [],
} as const satisfies CurrentMembershipScope;

/** Background organization work has no user or matter authority. */
export const createRootOrganizationBackgroundDb = (
  organizationId: SafeId<"organization">,
  database?: RlsDatabase<Transaction>,
): OrganizationBackgroundDb =>
  createOrganizationBackgroundDb(
    databaseOrRoot(database),
    brandPersistedOrganizationId(organizationId),
  );

export const createRootSafeDb = (
  options: RootScopedDbOptions,
  database?: RlsDatabase<Transaction>,
): SafeDb => {
  // This helper exists only because some modules are not allowed
  // to import the RLS database handle directly.
  if ("workspaceScope" in options) {
    return createMembershipSafeDb(databaseOrRoot(database), {
      organizationId: options.organizationId,
      userId: options.userId,
      serverValidatedWorkspaceIds:
        options.workspaceScope.serverValidatedWorkspaceIds,
    });
  }
  return createSafeDb(
    databaseOrRoot(database),
    options.workspaceIds,
    options.organizationId,
    options.userId,
  );
};

const membershipHandles = new WeakSet<object>();

const isMembershipHandle = <THandle extends object>(
  handle: THandle,
): handle is THandle & MembershipScope => membershipHandles.has(handle);

const markMembershipHandle = <THandle extends object>(
  handle: THandle,
): THandle & MembershipScope => {
  membershipHandles.add(handle);
  if (!isMembershipHandle(handle)) {
    return panic("markMembershipHandle: WeakSet membership check failed");
  }
  return handle;
};

const pinnedHandles = new WeakSet<object>();

const isPinnedHandle = <THandle extends object>(
  handle: THandle,
): handle is THandle & ExplicitPin => pinnedHandles.has(handle);

const markPinnedHandle = <THandle extends object>(
  handle: THandle,
): THandle & ExplicitPin => {
  pinnedHandles.add(handle);
  if (!isPinnedHandle(handle)) {
    return panic("markPinnedHandle: WeakSet membership check failed");
  }
  return handle;
};

/** A deferred read uses current membership without adding stored matter IDs. */
export const createRootMembershipScopedDb = (
  { organizationId, userId }: MembershipOptions,
  database?: RlsDatabase<Transaction>,
): MembershipScopedDb =>
  markMembershipHandle(
    createRootScopedDb(
      { organizationId, userId, workspaceScope: NO_STORED_WORKSPACES },
      database,
    ),
  );

/** The `Result` form of `createRootMembershipScopedDb`. */
export const createRootMembershipSafeDb = (
  { organizationId, userId }: MembershipOptions,
  database?: RlsDatabase<Transaction>,
): MembershipSafeDb =>
  markMembershipHandle(
    createRootSafeDb(
      { organizationId, userId, workspaceScope: NO_STORED_WORKSPACES },
      database,
    ),
  );

const createPinnedScopedDb = (
  options: PinnedOptions,
  database: RlsDatabase<Transaction> | undefined,
): PinnedScopedDb => markPinnedHandle(createRootScopedDb(options, database));

const createPinnedSafeDb = (
  options: PinnedOptions,
  database: RlsDatabase<Transaction> | undefined,
): PinnedSafeDb => markPinnedHandle(createRootSafeDb(options, database));

/**
 * The connections a token-authenticated call runs on: the application role
 * with no tenant settings for the SECURITY DEFINER token lookup, then scoped
 * to the tenant that lookup names.
 */
export type TokenScopedDatabase = {
  scoped: (scope: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user"> | null;
    workspaceIds: SafeId<"workspace">[];
  }) => ScopedDb;
  tenantless: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;
};

export const tokenScopedDatabase: TokenScopedDatabase = {
  scoped: createRootScopedDb,
  tenantless: async (fn) => await createTenantlessDb(rlsDb)(fn),
};

/**
 * A queued run a member requested, and the handles it acts through.
 *
 * The member proved access to the run's workspace when they queued it.
 * `writeDb` keeps that workspace pinned, for the run's own bookkeeping and
 * the output the member asked for. `inputDb` reads what the run works on
 * under the requester's membership as it stands now, so a run whose
 * requester has since lost the matter or the organization reads nothing.
 * Readers of documents, files and fields take `ContentReadDb`, which a
 * pinned handle is not. A run with no workspace (`workspaceId: null`) pins
 * nothing: its `writeDb` reaches only the member's own organization rows.
 */
export type RootRunActor<
  TRun extends SafeIdType,
  TWorkspace extends SafeId<"workspace"> | null = SafeId<"workspace">,
> = {
  writeDb: PinnedScopedDb;
  writeSafeDb: PinnedSafeDb;
  inputDb: MembershipScopedDb;
  inputSafeDb: MembershipSafeDb;
  /**
   * A write handle that also pins `sourceWorkspaceIds`, for one write whose
   * row records those matters as its data sources. Returns `null` unless the
   * requester can open every one of them now. A matter being deleted does not
   * count: the row policies that guard source data refuse it, so a row citing
   * it could never be read. This proves access only; a deletion can still
   * overlap the write, which must take `holdLiveSourceWorkspaces` as well.
   */
  writeDbWithReadableSources: (
    sourceWorkspaceIds: readonly SafeId<"workspace">[],
  ) => Promise<PinnedScopedDb | null>;
  organizationId: SafeId<"organization">;
  workspaceId: TWorkspace;
  userId: SafeId<"user">;
  runId: SafeId<TRun>;
};

type RootRunActorData<TWorkspace extends string | null> = {
  organizationId: string;
  workspaceId: TWorkspace;
  userId: string;
  runId: string;
};

export function createRootRunActor<TRun extends SafeIdType>(
  data: RootRunActorData<string>,
  brandRunId: (runId: string) => SafeId<TRun>,
  database?: RlsDatabase<Transaction>,
): RootRunActor<TRun>;
export function createRootRunActor<TRun extends SafeIdType>(
  data: RootRunActorData<string | null>,
  brandRunId: (runId: string) => SafeId<TRun>,
  database?: RlsDatabase<Transaction>,
): RootRunActor<TRun, SafeId<"workspace"> | null>;
export function createRootRunActor<TRun extends SafeIdType>(
  data: RootRunActorData<string | null>,
  brandRunId: (runId: string) => SafeId<TRun>,
  database?: RlsDatabase<Transaction>,
): RootRunActor<TRun, SafeId<"workspace"> | null> {
  const organizationId = brandPersistedOrganizationId(data.organizationId);
  const workspaceId =
    data.workspaceId === null
      ? null
      : brandValidatedWorkflowActorKey({
          organizationId: data.organizationId,
          workspaceId: data.workspaceId,
        }).workspaceId;
  const userId = brandPersistedUserId(data.userId);
  const tenant = {
    organizationId,
    userId,
    workspaceIds: workspaceId === null ? [] : [workspaceId],
  };
  const member = { organizationId, userId };
  const writeDb = createPinnedScopedDb(tenant, database);
  const inputDb = createRootMembershipScopedDb(member, database);
  return {
    organizationId,
    workspaceId,
    userId,
    runId: brandRunId(data.runId),
    writeDb,
    writeSafeDb: createPinnedSafeDb(tenant, database),
    inputDb,
    inputSafeDb: createRootMembershipSafeDb(member, database),
    writeDbWithReadableSources: async (sourceWorkspaceIds) => {
      if (sourceWorkspaceIds.length === 0) {
        return writeDb;
      }
      const readable = await inputDb((tx) =>
        tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(
            and(
              inArray(workspaces.id, [...sourceWorkspaceIds]),
              ne(workspaces.status, WORKSPACE_STATUS.deleting),
            ),
          )
          .limit(sourceWorkspaceIds.length),
      );
      if (readable.length !== sourceWorkspaceIds.length) {
        return null;
      }
      return createPinnedScopedDb(
        {
          ...tenant,
          workspaceIds: [...tenant.workspaceIds, ...sourceWorkspaceIds],
        },
        database,
      );
    },
  };
}
