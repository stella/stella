import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import type { OwnedResult } from "@stll/api-contract/ai-execution";

import type { SafeDb } from "@/api/db/safe-db-types";
import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import { stripMarkdownFences } from "@/api/lib/agent-skills/markdown-fences";
import { resolveCaching } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerTextDeps,
  generateCustomerText,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { generateTanStackTextForTask } from "@/api/lib/tanstack-ai-generate";
import { requireTanStackAIAvailableForTask } from "@/api/lib/tanstack-ai-models";

const REWRITE_PROMPT_MAX_CHARS = 2000;
const REWRITE_TIMEOUT_MS = 60_000;
const REWRITE_MAX_OUTPUT_TOKENS = 8192;

const rewriteSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const rewriteSkillResourceBodySchema = v.object({
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  prompt: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(REWRITE_PROMPT_MAX_CHARS),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "skills.rewrite-resource" },
  description:
    "Rewrite one file of an agent skill with the model, from a free-text " +
    "instruction and the file's current content. Returns the proposed " +
    "content without saving it: persist it with skills.resources.update, passing the returned updatedAt as expectedUpdatedAt. " +
    "Consumes AI usage.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: true,
  },
  params: rewriteSkillResourceParamsSchema,
  body: rewriteSkillResourceBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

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
      modelAdmission,
      body,
      memberRole,
      params,
      safeDb,
      session,
      user,
      getOrgAISettings,
    }) {
      const {
        managedAIResidency,
        orgAIConfig,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = await getOrgAISettings();
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }

      yield* requireTanStackAIAvailableForTask({
        dataClass: "customer",
        configStatus: orgAIConfigStatus,
        orgConfig: orgAIConfig,
        task: "short-text",
      });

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

      const resourceRows = yield* Result.await(
        safeDb((tx) =>
          tx
            .select({
              content: agentSkillResources.content,
              updatedAt: agentSkills.updatedAt,
              path: agentSkillResources.path,
            })
            .from(agentSkillResources)
            .innerJoin(
              agentSkills,
              eq(agentSkills.id, agentSkillResources.skillId),
            )
            .where(
              and(
                eq(agentSkillResources.skillId, params.skillId),
                eq(agentSkillResources.path, body.path),
              ),
            )
            .limit(1),
        ),
      );
      const resource = resourceRows.at(0);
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
      if (
        resource.content.length > LIMITS.agentSkillResourceModelContextMaxChars
      ) {
        return Result.err(
          new HandlerError({
            status: 413,
            code: SKILL_RESOURCE_REFUSAL_CODE.tooLargeForAi,
            message: "This file is too large to rewrite with AI",
          }),
        );
      }

      const aiAnalytics = createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId: session.activeOrganizationId,
          safeDb,
          serviceTier: "standard",
          userId: user.id,
          workspaceId: null,
        },
        feature: "skills.rewrite_resource",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
        properties: { organization_id: session.activeOrganizationId },
        traceId: Bun.randomUUIDv7(),
      });

      const prompt = buildPrompt({
        path: resource.path,
        instruction: body.prompt.trim(),
        currentContent: resource.content,
      });

      const generation = await Result.tryPromise({
        try: async () =>
          await generateCustomerText(
            {
              userId: user.id,
              dataClass: "customer",
              admission: configuredModelAdmission({ modelAdmission }),
              deadlineMs: REWRITE_TIMEOUT_MS,
              finishPolicy: "require-complete",
              maxOutputTokens: REWRITE_MAX_OUTPUT_TOKENS,
              task: "short-text",
              serviceTier: "standard",
              orgAIConfig,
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
            },
          ),
        catch: (cause) => {
          aiAnalytics.captureError(cause);
          return new HandlerError({
            status: 502,
            code: "internal_error",
            message: "Could not rewrite file. Please try again.",
            cause,
          });
        },
      });
      if (Result.isError(generation)) {
        return Result.err(generation.error);
      }

      const rewritten = stripMarkdownFences(generation.value.text);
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

      return Result.ok({
        updatedAt: resource.updatedAt,
        content: rewritten,
        path: resource.path,
        ranOn: ranOnOf(generation.value.execution),
      } satisfies OwnedResult<{
        updatedAt: Date;
        content: string;
        path: string;
      }>);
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
