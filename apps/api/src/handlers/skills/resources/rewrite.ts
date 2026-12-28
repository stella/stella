import { panic, Result } from "better-result";
import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import type { OwnedCallsResult } from "@stll/api-contract/ai-execution";

import type { SafeDb } from "@/api/db/safe-db-types";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import {
  type FileChange,
  type FileSnapshot,
  requestSkillChanges,
} from "@/api/lib/agent-skills/file-changes";
import { stripMarkdownFences } from "@/api/lib/agent-skills/markdown-fences";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { skillStateQuery } from "@/api/lib/agent-skills/skill-folder";
import {
  readSkillSnapshot,
  validateSkillPreview,
} from "@/api/lib/agent-skills/skill-snapshot";
import { resolveCaching } from "@/api/lib/ai-config";
import {
  createCompletionSession,
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerTextDeps,
  generateCustomerText,
} from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import {
  deadlineCutOf,
  ModelDeadlineExceededError,
} from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { generateTanStackTextForTask } from "@/api/lib/tanstack-ai-generate";
import { noMatter } from "@/api/lib/usage/usage-attribution";

const REWRITE_PROMPT_MAX_CHARS = 2000;
const REWRITE_MAX_OUTPUT_TOKENS = 8192;

/** The files of the skill a preview handed to the model. */
const previewReadEvent = ({
  skillId,
  path,
  readPaths,
}: {
  skillId: SafeId<"agentSkill">;
  path: string;
  readPaths: ReadonlySet<string>;
}) => ({
  action: AUDIT_ACTION.ACCESS,
  resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
  resourceId: skillId,
  metadata: { path, operation: "preview", readPaths: [...readPaths] },
});

const rewriteSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const rewriteSkillResourceBodySchema = v.object({
  preview: v.optional(
    v.strictObject({
      expectedCopyVersion: expectedCopyVersionSchema,
      state: skillStateQuery(),
    }),
  ),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  prompt: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(REWRITE_PROMPT_MAX_CHARS),
  ),
});

type RewriteResult = OwnedCallsResult<{
  copyVersion: string;
  path: string;
  content: string;
  changes: FileChange[];
}>;
const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "skills.rewrite-resource" },
  description:
    "Rewrite one file of an agent skill with the model, from a free-text " +
    "instruction and the file's current content. Returns the proposed " +
    "content without saving it: persist it with skills.resources.update, passing the returned copyVersion as expectedCopyVersion. " +
    "For a file change set including moves and splits, pass preview.expectedCopyVersion from skills.get. Review all returned changes before skills.resources.changes.create. Consumes AI usage.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: true,
  },
  params: rewriteSkillResourceParamsSchema,
  body: rewriteSkillResourceBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

const rewriteResource = (
  files: FileSnapshot[],
  path: string,
): Result<FileSnapshot, HandlerError> => {
  const resource = files.find((file) => file.path === path);
  if (!resource) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Resource not found",
      }),
    );
  }
  // The model reads the whole file in one prompt, so a file stored past
  // what a model may hold at once is not rewritten.
  if (resource.content.length > LIMITS.agentSkillResourceModelContextMaxChars) {
    return Result.err(
      new HandlerError({
        status: 413,
        code: SKILL_RESOURCE_REFUSAL_CODE.tooLargeForAi,
        message: "This file is too large to rewrite with AI",
      }),
    );
  }

  return Result.ok(resource);
};

/** The turns of the review spent the time, so the model answered too late. */
const tooLate = (deadlineMs: number) =>
  new ModelDeadlineExceededError({ deadlineMs });

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createRewriteSkillResource = (
  completionDeps: (
    safeDb: SafeDb,
  ) => CustomerCompletionDeps &
    Partial<Pick<CustomerTextDeps, "generateText">> = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      recordAuditEvent,
      modelAdmission,
      body,
      memberRole,
      params,
      request,
      safeDb,
      session,
      user,
      getOrgAISettings,
    }) {
      // All turns share the allowance.
      const budget = createRequestBudget({
        workMs: REQUEST_WORK_LIMIT_MS,
        signal: request.signal,
      });
      const {
        managedAIResidency,
        orgAIConfig,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = aiWorkSettings(await getOrgAISettings());

      if (!body.preview) {
        yield* Result.await(
          loadManagedSkill({
            safeDb,
            skillId: params.skillId,
            organizationId: session.activeOrganizationId,
            memberRole,
            userId: user.id,
            action: "edit",
          }),
        );
      }
      const snapshot = yield* Result.await(
        readSkillSnapshot(safeDb, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
          userId: user.id,
          expectedCopyVersion: body.preview?.expectedCopyVersion,
          resourcePath: body.preview ? undefined : body.path,
          state: body.preview?.state ?? "draft",
        }),
      );
      yield* requireEditableSkillOrigin(snapshot.skill.origin);
      const resource = yield* rewriteResource(snapshot.files, body.path);
      const aiAnalytics = createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId: session.activeOrganizationId,
          safeDb,
          serviceTier: "standard",
          userId: user.id,
          workspaceId: noMatter("organization"),
        },
        feature: "skills.rewrite_resource",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
        properties: { organization_id: session.activeOrganizationId },
        traceId: Bun.randomUUIDv7(),
      });

      const completion = createCompletionSession();
      const generate = async (
        prompt: string,
      ): Promise<Result<{ text: string }, HandlerError>> => {
        const deadline = budget
          .remaining()
          .mapError(() => tooLate(REQUEST_WORK_LIMIT_MS));
        if (Result.isError(deadline)) {
          return deadline;
        }
        return await Result.tryPromise({
          try: async () =>
            await generateCustomerText(
              {
                userId: user.id,
                dataClass: "customer",
                admission: configuredModelAdmission({ modelAdmission }),
                deadlineMs: deadline.value,
                finishPolicy: "require-complete",
                maxOutputTokens: REWRITE_MAX_OUTPUT_TOKENS,
                task: "short-text",
                serviceTier: "standard",
                orgAIConfig,
                orgAIConfigStatus,
                storedChat: null,
                managedAIResidency,
                organizationId: session.activeOrganizationId,
                // Root-scoped handler: no workspace id is available here.
                tenantWorkspaceIds: [],
                analytics: aiAnalytics,
                caching: resolveCaching({
                  promptCachingEnabled,
                  task: "short-text",
                  scopeKey: `${session.activeOrganizationId}:skills:${params.skillId}:${resource.path}`,
                }),
                prompt,
              },
              {
                generateText: async (cloud) =>
                  await generateTanStackTextForTask(cloud),
                ...completionDeps(safeDb),
                session: completion,
              },
            ),
          catch: (cause) => {
            const answered =
              cause instanceof ActionUnavailableError ||
              cause instanceof ModelDeadlineExceededError
                ? cause
                : deadlineCutOf(cause);
            if (answered) {
              return answered;
            }
            const left = budget
              .remaining()
              .mapError(() => tooLate(REQUEST_WORK_LIMIT_MS));
            if (Result.isError(left)) {
              return left.error;
            }
            aiAnalytics.captureError(cause);
            return new HandlerError({
              status: 502,
              code: "internal_error",
              message: "Could not rewrite file. Please try again.",
              cause,
            });
          },
        });
      };
      const { copyVersion } = snapshot;
      if (body.preview) {
        const readPaths = new Set<string>();
        const review = await requestSkillChanges({
          onRead: (path) => {
            readPaths.add(path);
          },
          files: snapshot.files,
          path: resource.path,
          instruction: body.prompt.trim(),
          copyVersion,
          generate,
        });
        const { skillId } = params;
        const event = previewReadEvent({ skillId, path: body.path, readPaths });
        yield* Result.await(
          budget.finish(
            async () =>
              await safeDb(async (tx) => await recordAuditEvent(tx, event)),
          ),
        );
        const proposed = yield* review;
        const changes = yield* validateSkillPreview(snapshot, proposed);
        return Result.ok({
          copyVersion,
          path: resource.path,
          content: resource.content,
          changes,
          ranOn:
            completion.ranOn() ??
            panic("A completed rewrite requires an execution"),
        } satisfies RewriteResult);
      }
      const generation = await generate(
        buildPrompt({
          path: resource.path,
          instruction: body.prompt.trim(),
          currentContent: resource.content,
        }),
      );
      if (Result.isError(generation)) {
        return Result.err(generation.error);
      }

      const rewritten = yield* validateRewrite(generation.value.text);
      return Result.ok({
        copyVersion,
        changes: [],
        content: rewritten,
        path: resource.path,
        ranOn:
          completion.ranOn() ??
          panic("A completed rewrite requires an execution"),
      } satisfies RewriteResult);
    },
  );

const buildPrompt = ({
  path,
  instruction,
  currentContent,
}: {
  path: string;
  instruction: string;
  currentContent: string;
}): string => `You are rewriting a file inside a stella agent skill bundle.

Rewrite the file below according to the user's instruction. Return ONLY the new
file contents, no preamble, no explanations, no surrounding code fences. Keep the
same general shape (Markdown, plain text, etc.) unless the instruction says
otherwise.

File path: ${path}

Instruction:
${instruction}

Current content:
\`\`\`
${currentContent}
\`\`\``;

export default createRewriteSkillResource();

const validateRewrite = (text: string) => {
  const rewritten = stripMarkdownFences(text);
  if (!rewritten) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: "internal_error",
        message: "Rewrite was empty. Please try again.",
      }),
    );
  }
  if (rewritten.length > LIMITS.agentSkillResourceModelContextMaxChars) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: SKILL_RESOURCE_REFUSAL_CODE.tooLarge,
        message: "Rewritten content exceeds the maximum size",
      }),
    );
  }

  return Result.ok(rewritten);
};
