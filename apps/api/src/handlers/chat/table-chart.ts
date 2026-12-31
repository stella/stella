import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { tableChartRequestSchema } from "@stll/api-contract/table-chart";

import { chatThreads } from "@/api/db/schema";
import type {
  TableChartCompletionDeps,
  TableChartDecisionCaller,
} from "@/api/handlers/chat/table-chart-plan";
import { planTableChart } from "@/api/handlers/chat/table-chart-plan";
import { resolveCaching } from "@/api/lib/ai-config";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import {
  aiWorkSettings,
  requireMemberAIAccess,
} from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerUsage,
  configuredModelAdmission,
  createSafeRootHandler,
  ownedActionMetering,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readableChatThreadPredicate } from "@/api/lib/chat/thread-access";
import {
  THREAD_STORED_CONTENT_SEND_MODE,
  threadStoredContentSendModeOf,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noMatter } from "@/api/lib/usage/usage-attribution";
import { decideMany } from "@/api/lib/workflow/decisions/decide";

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "chat.table-chart" },
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  // Validate privately: framework errors must not echo table contents.
  body: v.unknown(),
  aggregateMutation: {
    type: "independent",
    reason:
      "Plans a client-supplied table; decision logging and usage metering are owned by their append-only services, with no chat aggregate mutation.",
  },
} satisfies HandlerConfig;

type CreateTableChartOptions = {
  decide: TableChartDecisionCaller;
  /** Where the plan's decisions run; the running service's own by default. */
  completionDeps?: TableChartCompletionDeps | undefined;
};

export const createTableChart = ({
  decide,
  completionDeps = customerCompletionDeps,
}: CreateTableChartOptions) =>
  createSafeRootHandler(config, async function* (ctx) {
    const {
      actionSignal,
      body,
      modelAdmission,
      request,
      safeDb,
      session,
      user,
      getOrgAISettings,
    } = ctx;
    const parsed = v.safeParse(tableChartRequestSchema, body);
    const threadIdParsed = parsed.success
      ? v.safeParse(resourceIdSchema("chatThread"), parsed.output.threadId)
      : null;
    if (!parsed.success || !threadIdParsed?.success) {
      return yield* Result.err(
        new HandlerError({
          status: 400,
          message:
            "Table cannot be charted: provide a bounded rectangular table",
        }),
      );
    }
    const { headers, rows } = parsed.output;
    const threadId = threadIdParsed.output;
    const thread = yield* Result.await(
      safeDb(async (tx) =>
        (
          await tx
            .select({
              workspaceId: chatThreads.workspaceId,
              chatLocalRunTarget: chatThreads.chatLocalRunTarget,
              usedAnonymization: chatThreads.usedAnonymization,
            })
            .from(chatThreads)
            .where(
              and(
                eq(chatThreads.id, threadId),
                readableChatThreadPredicate({
                  organizationId: session.activeOrganizationId,
                  userId: user.id,
                }),
              ),
            )
            .limit(1)
        ).at(0),
      ),
    );
    if (!thread) {
      return yield* Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Chat thread not found",
        }),
      );
    }
    const sendMode = threadStoredContentSendModeOf(thread);
    if (sendMode === THREAD_STORED_CONTENT_SEND_MODE.anonymized) {
      return Result.ok({ status: "unavailable" as const });
    }

    const orgAISettings = aiWorkSettings(await getOrgAISettings());
    const {
      managedAIResidency,
      orgAIConfig,
      orgAIConfigStatus,
      promptCachingEnabled,
    } = orgAISettings;
    yield* Result.await(
      requireMemberAIAccess({
        organizationId: session.activeOrganizationId,
        orgAIConfigStatus,
        safeDb,
        userId: user.id,
      }),
    );

    const authorization = yield* Result.await(
      authorizeHandlerUsage({
        metering: ownedActionMetering({
          metering: { actionType: "chat", modelTask: "short-text" },
          ...orgAISettings,
          storedChat: sendMode,
        }),
        organizationId: session.activeOrganizationId,
        orgAIConfig,
        orgAIConfigStatus,
        workspaceId: thread.workspaceId,
        userId: user.id,
        safeDb,
        ctx,
      }),
    );

    return await authorization.execute(async () => {
      const admission = configuredModelAdmission({ modelAdmission });
      const abortSignal = actionSignal ?? request.signal;
      const usageMetering = {
        actionType: "chat",
        organizationId: session.activeOrganizationId,
        safeDb,
        userId: user.id,
        workspaceId: thread.workspaceId ?? noMatter("unscoped_chat"),
        serviceTier: "standard",
      } as const;
      return await planTableChart({
        table: { headers, rows },
        storedChat: sendMode,
        decide,
        completion: completionDeps(safeDb),
        decisionOptions: {
          orgAIConfig,
          orgAIConfigStatus,
          abortSignal,
          usageMetering: { ...usageMetering, callId: Bun.randomUUIDv7() },
          generation: {
            dataClass: "customer",
            userId: user.id,
            orgAIConfig,
            managedAIResidency,
            organizationId: session.activeOrganizationId,
            admission,
            tenantWorkspaceIds: [],
            task: "short-text",
            serviceTier: "standard",
            caching: resolveCaching({
              promptCachingEnabled,
              task: "short-text",
              scopeKey: null,
            }),
            prompt: "Decide the chart of the supplied table.",
            analytics: createTanStackAIAnalyticsCallbacks({
              dataClass: "customer",
              feature: "chat.table-chart",
              modelTask: "short-text",
              orgAIConfig,
              modelTier: admission.modelTier,
              organizationId: session.activeOrganizationId,
              traceId: Bun.randomUUIDv7(),
              usageMetering,
            }),
          },
        },
      });
    });
  });

const tableChart = createTableChart({ decide: decideMany });

export default tableChart;
