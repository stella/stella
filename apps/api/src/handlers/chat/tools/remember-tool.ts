import { toolDefinition } from "@tanstack/ai";
import { Result } from "better-result";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { AI_MEMORY_KINDS } from "@/api/db/schema";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import { resolveFeatureAccess } from "@/api/lib/auth/feature-access/context";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatDurableRefText } from "@/api/lib/chat/ref-registry";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readMemoryInAnswers } from "@/api/lib/db/account-row";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import {
  AI_MEMORY_FEATURE_ID,
  REMEMBER_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import { sanitizeMemoryContent } from "@/api/lib/memory/memory-content-safety";
import {
  memoryWriteRefusalChatToolError,
  persistExplicitMemory,
  resolveMemoryWriteScope,
} from "@/api/lib/memory/persist-explicit-memory";
import type { MemoryWriteScopeRequest } from "@/api/lib/memory/persist-explicit-memory";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

export { REMEMBER_TOOL_NAME } from "@/api/lib/feature-access/registry";

const rememberToolInputSchema = v.strictObject({
  content: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(2000),
    v.description(
      "The fact, preference, instruction, or decision to remember.",
    ),
  ),
  kind: v.optional(
    v.pipe(
      v.picklist(AI_MEMORY_KINDS),
      v.description(
        "What kind of memory this is. `fact`, `decision`, and `relationship` are only valid when the chat is scoped to a matter.",
      ),
    ),
  ),
  scope: v.optional(
    v.pipe(
      v.picklist(["user", "workspace"]),
      v.description(
        "`user` for cross-matter preferences/instructions; `workspace` scopes the memory to the chat's matter (only available in a matter chat).",
      ),
    ),
  ),
  replaces: v.optional(
    resourceIdSchema("aiMemory", {
      description:
        "Optional memoryId of an existing active or stale memory in the same scope that this memory replaces. When valid, the superseded memory is archived and linked to this replacement.",
    }),
  ),
});

const rememberToolOutputSchema = v.strictObject({
  status: v.literal("saved"),
  memoryId: v.string(),
});

type RememberToolInput = v.InferOutput<typeof rememberToolInputSchema>;

type CreateRememberToolProps = {
  authority: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  // Memory writes must leave an audit trail like the REST memories
  // handlers; the audit row commits in the same transaction as the
  // insert.
  recordAuditEvent: AuditRecorder;
  /**
   * The transactional memory write, which proves the member's live authority
   * before inserting. Tests that cover the tool's own scope decisions replace
   * it; the write itself is covered by its Postgres tests.
   */
  persistMemory?: typeof persistExplicitMemory;
  safeDb: SafeDb;
  // Resolve immediately before persistence so matter/entity refs registered by
  // tools or subagents earlier in the same streaming turn are included. User-
  // scoped memories keep this provenance too, preventing later cross-matter
  // replay after access to a source matter is revoked.
  resolveSourceDataWorkspaceIds: () => readonly SafeId<"workspace">[];
  // A memory outlives this thread, whose chat refs name nothing elsewhere:
  // the registry turns them into canonical links before storage.
  toDurableRefText: (text: string) => ChatDurableRefText;
  userId: SafeId<"user">;
  // The matter this chat is bound to, when any. Required for
  // workspace-scoped memory and for the matter-specific kinds.
  workspaceId: SafeId<"workspace"> | null;
  /** The turn's statuses of the member's accessible matters. */
  workspaceStatusById: ReadonlyMap<string, AccessibleWorkspace["status"]>;
};

type MemoryWriteScopeRequestOptions = Pick<
  RememberToolInput,
  "kind" | "scope"
> & {
  workspaceId: SafeId<"workspace"> | null;
};

const memoryWriteScopeRequest = ({
  kind = "preference",
  scope = "user",
  workspaceId,
}: MemoryWriteScopeRequestOptions): Result<
  MemoryWriteScopeRequest,
  ChatToolError
> => {
  if (scope === "user") {
    return Result.ok({ scope, kind });
  }
  if (workspaceId === null) {
    return Result.err(
      new ChatToolError({
        kind: "invalid-input",
        message:
          "Workspace-scoped memory is only available when the chat is connected to a matter.",
      }),
    );
  }
  return Result.ok({ scope, kind, workspaceId });
};

export const createRememberTool = ({
  authority,
  organizationId,
  recordAuditEvent,
  persistMemory = persistExplicitMemory,
  safeDb,
  resolveSourceDataWorkspaceIds,
  toDurableRefText,
  userId,
  workspaceId,
  workspaceStatusById,
}: CreateRememberToolProps) =>
  toolDefinition({
    name: REMEMBER_TOOL_NAME,
    description:
      'Persist a durable memory about the user or this matter so future chats can apply it. Use sparingly for genuinely reusable facts (a stated drafting preference, a recurring instruction, a settled decision about this matter), not for one-off task details. Defaults to a `user` memory; pass `scope: "workspace"` (the stored value for the matter scope) only when the chat is connected to a matter and the memory is matter-specific.',
    inputSchema: toTanStackToolSchema(rememberToolInputSchema),
    outputSchema: toTanStackToolSchema(rememberToolOutputSchema),
  }).server(async ({ content, kind, replaces, scope }) => {
    // A plain async function rather than `Result.gen`: the generator would
    // re-raise a rejected await as a `Panic` instead of its own error.
    const saved = await (async (): Promise<
      Result<{ status: "saved"; memoryId: string }, ChatToolError>
    > => {
      const scopeRequest = memoryWriteScopeRequest({
        kind,
        scope,
        workspaceId,
      });
      if (Result.isError(scopeRequest)) {
        return Result.err(scopeRequest.error);
      }
      // Authorized on every call, with the same checks as the REST route.
      const workspaceStatus =
        workspaceId === null ? undefined : workspaceStatusById.get(workspaceId);
      const authorizedScope = resolveMemoryWriteScope({
        accessibleWorkspaces:
          workspaceId === null || workspaceStatus === undefined
            ? []
            : [{ id: workspaceId, status: workspaceStatus }],
        authority,
        organizationId,
        request: scopeRequest.value,
        userId,
      });
      if (Result.isError(authorizedScope)) {
        return Result.err(
          memoryWriteRefusalChatToolError(authorizedScope.error),
        );
      }

      // The stored content is replayed into future system prompts across
      // this scope, so refuse anything carrying model-control sequences
      // before it can become a persistent injection vector.
      const sanitizedContentResult = sanitizeMemoryContent({
        origin: "model",
        text: toDurableRefText(content),
      }).mapError(
        () =>
          new ChatToolError({
            kind: "invalid-input",
            message:
              "That memory could not be saved because it contained control or model-instruction sequences.",
          }),
      );
      if (Result.isError(sanitizedContentResult)) {
        return Result.err(sanitizedContentResult.error);
      }

      // Asked again when the call runs: the person may have turned "Use
      // memory in answers" off on another device since the turn began.
      const decision = await safeDb(async (tx) => ({
        access: await resolveFeatureAccess({
          tx,
          organizationId,
          userId,
          featureId: AI_MEMORY_FEATURE_ID,
        }),
        memoryInAnswers: await readMemoryInAnswers(tx, userId),
      }));
      if (Result.isError(decision)) {
        return Result.err(
          new ChatToolError({
            kind: "server-defect",
            message: "Failed to check memory access.",
            cause: decision.error,
          }),
        );
      }
      if (decision.value.access.status !== "enabled") {
        return Result.err(
          new ChatToolError({
            kind: "unavailable",
            message: "Memory is unavailable for this account.",
          }),
        );
      }
      if (!decision.value.memoryInAnswers) {
        return Result.err(
          new ChatToolError({
            kind: "unavailable",
            message:
              "The person has turned memory off, so nothing was saved. Do not offer to remember things in this chat.",
          }),
        );
      }

      const parsedReplaces =
        replaces === undefined
          ? undefined
          : v.safeParse(resourceIdSchema("aiMemory"), replaces);
      const replacesMemoryId = parsedReplaces?.success
        ? parsedReplaces.output
        : undefined;
      const sourceDataWorkspaceIds = resolveSourceDataWorkspaceIds();
      const insertResult = await safeDb(
        async (tx) =>
          await persistMemory({
            tx,
            recordAuditEvent,
            ...(replacesMemoryId !== undefined ? { replacesMemoryId } : {}),
            scope: authorizedScope.value,
            memory: {
              content: sanitizedContentResult.value,
              language: null,
              sourceDataWorkspaceIds,
              source: "tool",
              pinned: false,
            },
          }),
      );

      if (Result.isError(insertResult)) {
        return Result.err(
          new ChatToolError({
            kind: "server-defect",
            message: "Failed to save memory.",
            cause: insertResult.error,
          }),
        );
      }
      if (insertResult.value.type === "authority_unavailable") {
        return Result.err(
          memoryWriteRefusalChatToolError(insertResult.value.error),
        );
      }
      return Result.ok({
        status: "saved",
        memoryId: insertResult.value.id,
      } as const);
    })();
    // TanStack AI reports a tool failure by the error its server function
    // throws.
    if (Result.isError(saved)) {
      throw saved.error;
    }
    return saved.value;
  });
