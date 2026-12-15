import { panic, Result, TaggedError } from "better-result";
import { and, eq } from "drizzle-orm";

import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import type { PermissionInput } from "@stll/permissions";

import { AI_MEMORY_SCOPE_FREE_KINDS, aiMemories } from "@/api/db/schema";
import type { AiMemoryKind, AiMemoryScope } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockMemberAccessRow,
  lockWorkspaceLifecycle,
} from "@/api/lib/db/aggregate-lock";
import { hasCurrentActiveWorkspaceMemberPermission } from "@/api/lib/db/member-authority";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { defineLifecycle, transitionLifecycle } from "@/api/lib/db/transitions";
import {
  ChatToolError,
  ConcurrentModificationError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { isMemberRole } from "@/api/lib/member-roles";
import { createMemoryDedupIdentity } from "@/api/lib/memory/memory-dedup";
import type { MemoryDedupScope } from "@/api/lib/memory/memory-dedup";
import {
  hasCurrentMemberPermission,
  hasMemberPermission,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

/**
 * Shared authorization for explicit memory writes, used by every transport
 * that reaches `persistExplicitMemory` on behalf of a member (REST, chat).
 * `resolveMemoryWriteScope` checks the member's permission for the requested
 * scope, the target matter of a matter-scoped memory, and the kind/scope
 * rule. It mints the only value `persistExplicitMemory` accepts as the row's
 * owner, so an unchecked scope cannot reach the insert. Callers run it per
 * write, not once per session or tool registration.
 */
export type MemoryWriteScopeRequest =
  | { scope: "organization"; kind: AiMemoryKind }
  | { scope: "user"; kind: AiMemoryKind }
  | {
      scope: "workspace";
      kind: AiMemoryKind;
      workspaceId: SafeId<"workspace">;
    };

const MEMORY_WRITE_PERMISSIONS = {
  organization: { firmMemory: ["create"] },
  user: { chat: ["create"] },
  workspace: { chat: ["create"], workspace: ["update"] },
} as const satisfies Record<AiMemoryScope, PermissionInput>;

// Mirrors the DB CHECK `ai_memories_kind_scope_check`: matter-derived kinds
// may only live at workspace scope, so a fact about one matter can never be
// saved as user or firm (cross-matter) memory.
const SCOPE_FREE_KINDS: ReadonlySet<AiMemoryKind> = new Set(
  AI_MEMORY_SCOPE_FREE_KINDS,
);

export type MemoryWriteRefusalCode =
  | "forbidden"
  | "workspace-not-found"
  | "workspace-not-active"
  | "kind-requires-workspace";

export class MemoryWriteRefusedError extends TaggedError(
  "MemoryWriteRefusedError",
)<{
  code: MemoryWriteRefusalCode;
  kind: AiMemoryKind;
  message: string;
}> {}

type MemoryWriteTarget = MemoryDedupScope & {
  createdBy: SafeId<"user">;
  kind: AiMemoryKind;
  organizationId: SafeId<"organization">;
};

class MemoryWriteScopeProof {
  readonly #target: MemoryWriteTarget;
  constructor(target: MemoryWriteTarget) {
    this.#target = target;
  }
  get target(): MemoryWriteTarget {
    return this.#target;
  }
}

/** Every check passed; the row's owner, kind and author come from here. */
export type AuthorizedMemoryWriteScope = MemoryWriteScopeProof;

type ResolveMemoryWriteScopeOptions = {
  /**
   * The matters the member can access, with their current status, resolved
   * server-side for this request. Read only for a workspace-scoped request;
   * the stored id is taken from here, never from the request.
   */
  accessibleWorkspaces: readonly AccessibleWorkspace[];
  authority: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  request: MemoryWriteScopeRequest;
  userId: SafeId<"user">;
};

const resolveMemoryOwner = ({
  accessibleWorkspaces,
  request,
  userId,
}: Pick<
  ResolveMemoryWriteScopeOptions,
  "accessibleWorkspaces" | "request" | "userId"
>): Result<MemoryDedupScope, MemoryWriteRefusalCode> => {
  switch (request.scope) {
    case "organization": {
      return Result.ok({
        scope: "organization",
        userId: null,
        workspaceId: null,
      });
    }
    case "user": {
      return Result.ok({ scope: "user", userId, workspaceId: null });
    }
    case "workspace": {
      const workspace = accessibleWorkspaces.find(
        ({ id }) => id === request.workspaceId,
      );
      if (workspace === undefined) {
        return Result.err("workspace-not-found");
      }
      if (!workspaceAcceptsWrites(workspace.status)) {
        return Result.err("workspace-not-active");
      }
      return Result.ok({
        scope: "workspace",
        userId: null,
        workspaceId: workspace.id,
      });
    }
    default: {
      request satisfies never;
      return panic(`Unhandled memory scope: ${String(request)}`);
    }
  }
};

const MEMORY_WRITE_REFUSAL_MESSAGES = {
  forbidden: "Forbidden",
  "workspace-not-found": "Workspace not found",
  "workspace-not-active": "Workspace is archived or unavailable",
  "kind-requires-workspace": "Kind is only allowed on workspace-scoped memory",
} as const satisfies Record<MemoryWriteRefusalCode, string>;

const memoryWriteRefusal = (code: MemoryWriteRefusalCode, kind: AiMemoryKind) =>
  new MemoryWriteRefusedError({
    code,
    kind,
    message: MEMORY_WRITE_REFUSAL_MESSAGES[code],
  });

const refuse = (code: MemoryWriteRefusalCode, kind: AiMemoryKind) =>
  Result.err(memoryWriteRefusal(code, kind));

/**
 * Checks run in the order the REST create route has always reported them:
 * the target matter, then the member's permission, then the kind/scope rule.
 */
export const resolveMemoryWriteScope = ({
  accessibleWorkspaces,
  authority,
  organizationId,
  request,
  userId,
}: ResolveMemoryWriteScopeOptions): Result<
  AuthorizedMemoryWriteScope,
  MemoryWriteRefusedError
> => {
  const owner = resolveMemoryOwner({ accessibleWorkspaces, request, userId });
  if (Result.isError(owner)) {
    return refuse(owner.error, request.kind);
  }
  if (
    !hasMemberPermission(authority, MEMORY_WRITE_PERMISSIONS[request.scope])
  ) {
    return refuse("forbidden", request.kind);
  }
  if (
    owner.value.scope !== "workspace" &&
    !SCOPE_FREE_KINDS.has(request.kind)
  ) {
    return refuse("kind-requires-workspace", request.kind);
  }
  return Result.ok(
    new MemoryWriteScopeProof({
      ...owner.value,
      createdBy: userId,
      kind: request.kind,
      organizationId,
    }),
  );
};

// The REST route has always answered an inaccessible and an archived matter
// alike, so archived matters are not distinguishable from absent ones there.
const MEMORY_WRITE_REFUSAL_HTTP = {
  forbidden: { status: 403, message: "Forbidden" },
  "workspace-not-found": { status: 404, message: "Workspace not found" },
  "workspace-not-active": { status: 404, message: "Workspace not found" },
  "kind-requires-workspace": { status: 400, message: null },
} as const satisfies Record<
  MemoryWriteRefusalCode,
  { status: number; message: string | null }
>;

export const memoryWriteRefusalHandlerError = ({
  code,
  kind,
}: MemoryWriteRefusedError): HandlerError => {
  const { status, message } = MEMORY_WRITE_REFUSAL_HTTP[code];
  return new HandlerError({
    status,
    message:
      message ?? `Kind "${kind}" is only allowed on workspace-scoped memory`,
  });
};

const memoryWriteRefusalChatMessage = ({
  code,
  kind,
}: MemoryWriteRefusedError): string => {
  switch (code) {
    case "forbidden": {
      return "You do not have permission to manage shared matter memory.";
    }
    case "workspace-not-found": {
      return "The chat's matter is not accessible.";
    }
    case "workspace-not-active": {
      return "The chat's matter is archived or unavailable, so its memory cannot change.";
    }
    case "kind-requires-workspace": {
      return `Kind "${kind}" is only allowed on matter-scoped memory.`;
    }
    default: {
      code satisfies never;
      return panic(`Unhandled memory write refusal: ${String(code)}`);
    }
  }
};

export const memoryWriteRefusalChatToolError = (
  error: MemoryWriteRefusedError,
): ChatToolError =>
  new ChatToolError({
    kind: "invalid-input",
    message: memoryWriteRefusalChatMessage(error),
    cause: error,
  });

type ExplicitMemoryContent = Pick<
  typeof aiMemories.$inferInsert,
  "content" | "language" | "pinned" | "source"
> & {
  sourceDataWorkspaceIds: readonly SafeId<"workspace">[];
};

type PersistExplicitMemoryOptions = {
  memory: ExplicitMemoryContent;
  metadataOnConflict?:
    | {
        language?: string | null | undefined;
        pinned?: boolean | undefined;
      }
    | undefined;
  recordAuditEvent: AuditRecorder;
  /**
   * Optional active/stale predecessor memory to archive and link via
   * `supersededById` in the same transaction when org, scope, owner, and
   * source-matter provenance match.
   */
  replacesMemoryId?: SafeId<"aiMemory"> | undefined;
  scope: AuthorizedMemoryWriteScope;
  tx: Transaction;
};

export type PersistExplicitMemoryResult =
  | {
      id: SafeId<"aiMemory">;
      superseded?: boolean | undefined;
      type: "created" | "existing" | "reactivated";
    }
  | {
      error: MemoryWriteRefusedError;
      type: "authority_unavailable";
    };

const AI_MEMORY_SUPERSEDE_LIFECYCLE = defineLifecycle({
  table: aiMemories,
  key: "id",
  graphs: {
    status: {
      edges: {
        active: ["archived"],
        stale: ["archived"],
        suggested: [],
        archived: [],
      },
      terminal: [],
    },
  },
});

type SupersedeCandidateRow = {
  id: SafeId<"aiMemory">;
  organizationId: SafeId<"organization">;
  scope: AiMemoryScope;
  sourceDataWorkspaceIds: readonly SafeId<"workspace">[];
  status: typeof aiMemories.$inferSelect.status;
  userId: SafeId<"user"> | null;
  workspaceId: SafeId<"workspace"> | null;
};

type CanSupersedeMemoryOptions = {
  predecessor: SupersedeCandidateRow;
  sourceDataWorkspaceIds: readonly SafeId<"workspace">[];
  successorId: SafeId<"aiMemory">;
  target: MemoryWriteTarget;
};

const sameWorkspaceIdSet = (
  left: readonly SafeId<"workspace">[],
  right: readonly SafeId<"workspace">[],
): boolean => {
  const leftSet = new Set<string>(left);
  const rightSet = new Set<string>(right);
  if (leftSet.size !== rightSet.size) {
    return false;
  }
  for (const id of leftSet) {
    if (!rightSet.has(id)) {
      return false;
    }
  }
  return true;
};

/**
 * Write-time supersession is permitted only when the predecessor is a distinct
 * active or stale memory in the exact same organization, scope, owner, and
 * source-matter provenance set (never crossing scopes or laundering provenance).
 */
export const canSupersedeMemory = ({
  predecessor,
  sourceDataWorkspaceIds,
  successorId,
  target,
}: CanSupersedeMemoryOptions): boolean =>
  predecessor.id !== successorId &&
  (predecessor.status === "active" || predecessor.status === "stale") &&
  predecessor.organizationId === target.organizationId &&
  predecessor.scope === target.scope &&
  predecessor.userId === target.userId &&
  predecessor.workspaceId === target.workspaceId &&
  sameWorkspaceIdSet(
    predecessor.sourceDataWorkspaceIds,
    sourceDataWorkspaceIds,
  );

type SupersedePredecessorOptions = {
  predecessorId: SafeId<"aiMemory">;
  recordAuditEvent: AuditRecorder;
  sourceDataWorkspaceIds: readonly SafeId<"workspace">[];
  successorId: SafeId<"aiMemory">;
  target: MemoryWriteTarget;
  tx: Transaction;
};

const supersedePredecessorMemory = async ({
  predecessorId,
  recordAuditEvent,
  sourceDataWorkspaceIds,
  successorId,
  target,
  tx,
}: SupersedePredecessorOptions): Promise<boolean> => {
  if (predecessorId === successorId) {
    return false;
  }
  const predecessor = (
    await tx
      .select({
        id: aiMemories.id,
        organizationId: aiMemories.organizationId,
        scope: aiMemories.scope,
        sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
        status: aiMemories.status,
        userId: aiMemories.userId,
        workspaceId: aiMemories.workspaceId,
      })
      .from(aiMemories)
      .where(
        and(
          eq(aiMemories.id, predecessorId),
          eq(aiMemories.organizationId, target.organizationId),
        ),
      )
      .limit(1)
  ).at(0);

  if (
    predecessor === undefined ||
    !canSupersedeMemory({
      predecessor,
      sourceDataWorkspaceIds,
      successorId,
      target,
    })
  ) {
    return false;
  }

  const transitioned = await transitionLifecycle({
    tx,
    spec: AI_MEMORY_SUPERSEDE_LIFECYCLE,
    id: predecessor.id,
    moves: { status: { from: ["active", "stale"], to: "archived" } },
    set: {
      archivedAt: new Date(),
      supersededById: successorId,
    },
    recordTransitionAuditEvent: async (auditTx) => {
      await recordAuditEvent(auditTx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
        resourceId: predecessor.id,
        workspaceId: predecessor.workspaceId,
        changes: {
          status: { old: predecessor.status, new: "archived" },
          supersededById: { old: null, new: successorId },
        },
      });
    },
  });
  return transitioned.type === "transitioned";
};

type HoldCurrentMemoryWriteAuthorityOptions = {
  organizationId: SafeId<"organization">;
  permissions: PermissionInput;
  scope: AiMemoryScope;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/** Hold the live member and matter authority needed by one explicit write. */
export const holdCurrentMemoryWriteAuthority = async ({
  organizationId,
  permissions,
  scope,
  tx,
  userId,
  workspaceId,
}: HoldCurrentMemoryWriteAuthorityOptions): Promise<boolean> => {
  if (scope === "workspace") {
    if (workspaceId === null) {
      return false;
    }
    // Archive and deletion take this fence before changing the workspace.
    // Holding it through the access proof and memory write prevents a cached
    // request authorization from surviving a committed lifecycle transition.
    await lockWorkspaceLifecycle(tx, workspaceId);
    return await hasCurrentActiveWorkspaceMemberPermission({
      db: tx,
      organizationId,
      permissions,
      userId,
      workspaceId,
    });
  }
  const member = await lockMemberAccessRow({
    tx,
    organizationId,
    userId,
    mode: "share",
  });
  return (
    member !== undefined &&
    isMemberRole(member.role) &&
    hasCurrentMemberPermission(member.role, permissions)
  );
};

const MEMORY_DEDUP_MAX_ATTEMPTS = 3;

type InsertOrLockMemoryOptions = {
  tx: Transaction;
  values: typeof aiMemories.$inferInsert;
  attempt?: number;
  recordAuditEvent: AuditRecorder;
};

type InsertOrLockMemoryResult =
  | { type: "inserted"; id: SafeId<"aiMemory"> }
  | {
      type: "existing";
      memory: Pick<
        typeof aiMemories.$inferSelect,
        "id" | "language" | "pinned" | "status"
      >;
    };

const insertOrLockMemory = async ({
  tx,
  values,
  recordAuditEvent,
  attempt = 1,
}: InsertOrLockMemoryOptions): Promise<InsertOrLockMemoryResult> => {
  const [inserted] = await tx
    .insert(aiMemories)
    .values(values)
    .onConflictDoNothing({
      target: [aiMemories.organizationId, aiMemories.dedupKey],
    })
    .returning({ id: aiMemories.id });

  if (inserted) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
      resourceId: inserted.id,
      workspaceId: values.workspaceId ?? null,
      changes: {
        created: {
          old: null,
          new: { scope: values.scope, kind: values.kind },
        },
      },
    });
    return { type: "inserted", id: inserted.id };
  }
  const [existing] = await tx
    .select({
      id: aiMemories.id,
      language: aiMemories.language,
      pinned: aiMemories.pinned,
      status: aiMemories.status,
    })
    .from(aiMemories)
    .where(
      and(
        eq(aiMemories.organizationId, values.organizationId),
        eq(aiMemories.dedupKey, values.dedupKey),
      ),
    )
    .limit(1)
    .for("update");

  if (existing) {
    return { type: "existing", memory: existing };
  }
  if (attempt >= MEMORY_DEDUP_MAX_ATTEMPTS) {
    return abortTransaction(
      new ConcurrentModificationError({
        message: "Memory changed repeatedly while saving; retry the request",
      }),
    );
  }
  // A confirmed deletion can remove the conflict between INSERT and SELECT.
  return await insertOrLockMemory({
    tx,
    values,
    recordAuditEvent,
    attempt: attempt + 1,
  });
};

/**
 * Insert an explicit user/tool memory under the database's exact-dedup
 * constraint. Active duplicates are idempotent. An explicit duplicate of an
 * inactive row reactivates it; background extraction deliberately does not use
 * this helper, so dismissed suggestions remain tombstones.
 */
export const persistExplicitMemory = async ({
  memory,
  metadataOnConflict,
  recordAuditEvent,
  replacesMemoryId,
  scope: { target },
  tx,
}: PersistExplicitMemoryOptions): Promise<PersistExplicitMemoryResult> => {
  if (
    !(await holdCurrentMemoryWriteAuthority({
      organizationId: target.organizationId,
      permissions: MEMORY_WRITE_PERMISSIONS[target.scope],
      scope: target.scope,
      tx,
      userId: target.createdBy,
      workspaceId: target.workspaceId,
    }))
  ) {
    return {
      error: memoryWriteRefusal(
        target.scope === "workspace" ? "workspace-not-active" : "forbidden",
        target.kind,
      ),
      type: "authority_unavailable",
    };
  }
  const identity = createMemoryDedupIdentity({
    ...target,
    content: memory.content,
    sourceDataWorkspaceIds: memory.sourceDataWorkspaceIds,
  });
  const values = {
    organizationId: target.organizationId,
    scope: target.scope,
    userId: target.userId,
    workspaceId: target.workspaceId,
    kind: target.kind,
    content: memory.content,
    dedupKey: identity.dedupKey,
    language: memory.language,
    sourceDataWorkspaceIds: identity.sourceDataWorkspaceIds,
    source: memory.source,
    status: "active",
    pinned: memory.pinned,
    createdBy: target.createdBy,
  } satisfies typeof aiMemories.$inferInsert;
  const locked = await insertOrLockMemory({ tx, values, recordAuditEvent });
  const finalizeWithSupersession = async (
    result: Extract<
      PersistExplicitMemoryResult,
      { type: "created" | "existing" | "reactivated" }
    >,
  ): Promise<PersistExplicitMemoryResult> => {
    if (replacesMemoryId === undefined) {
      return result;
    }
    const superseded = await supersedePredecessorMemory({
      predecessorId: replacesMemoryId,
      recordAuditEvent,
      sourceDataWorkspaceIds: identity.sourceDataWorkspaceIds,
      successorId: result.id,
      target,
      tx,
    });
    return { ...result, superseded };
  };
  if (locked.type === "inserted") {
    return await finalizeWithSupersession({ id: locked.id, type: "created" });
  }
  const existing = locked.memory;
  const nextLanguage =
    metadataOnConflict?.language !== undefined &&
    metadataOnConflict.language !== existing.language
      ? metadataOnConflict.language
      : undefined;
  const nextPinned =
    metadataOnConflict?.pinned !== undefined &&
    metadataOnConflict.pinned !== existing.pinned
      ? metadataOnConflict.pinned
      : undefined;
  const metadataSet: { language?: string | null; pinned?: boolean } = {
    ...(nextLanguage !== undefined ? { language: nextLanguage } : {}),
    ...(nextPinned !== undefined ? { pinned: nextPinned } : {}),
  };
  const metadataChanges = {
    ...(metadataSet.language !== undefined
      ? {
          language: {
            old: existing.language,
            new: metadataSet.language,
          },
        }
      : {}),
    ...(metadataSet.pinned !== undefined
      ? { pinned: { old: existing.pinned, new: metadataSet.pinned } }
      : {}),
  };

  if (existing.status === "active") {
    if (Object.keys(metadataSet).length === 0) {
      return await finalizeWithSupersession({
        id: existing.id,
        type: "existing",
      });
    }
    await tx
      .update(aiMemories)
      .set(metadataSet)
      .where(eq(aiMemories.id, existing.id));
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
      resourceId: existing.id,
      workspaceId: values.workspaceId ?? null,
      changes: metadataChanges,
    });
    return await finalizeWithSupersession({
      id: existing.id,
      type: "existing",
    });
  }

  await tx
    .update(aiMemories)
    .set({
      status: "active",
      archivedAt: null,
      supersededById: null,
      lastUsedAt: new Date(),
      ...metadataSet,
    })
    .where(eq(aiMemories.id, existing.id));
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
    resourceId: existing.id,
    workspaceId: values.workspaceId ?? null,
    changes: {
      status: { old: existing.status, new: "active" },
      ...metadataChanges,
    },
  });
  return await finalizeWithSupersession({
    id: existing.id,
    type: "reactivated",
  });
};
