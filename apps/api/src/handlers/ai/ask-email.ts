import { Result } from "better-result";

import { isEntityKind } from "@stll/api-contract";
import type {
  OutlookAIAskResponse,
  OutlookAIAskSource,
} from "@stll/api-contract/outlook-ai";

import { resolveEmailWorkspace } from "@/api/handlers/ai/email-workspace";
import { loadMatterSearchContexts } from "@/api/handlers/search/ai";
import { resolveCaching } from "@/api/lib/ai-config";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import type {
  EntityGlobalSearchHit,
  GlobalSearchHit,
} from "@/api/lib/search/types";
import { noMatter } from "@/api/lib/usage/usage-attribution";

import {
  buildEmailAskMessage,
  citedPassageNumbers,
  EMAIL_ASK_SYSTEM_PROMPT,
  EMAIL_GENERATION_TASK,
  type EmailAskPassage,
  type EmailCompletionDeps,
  generateEmailText,
} from "./email-generation";
import { loadEmailSkill, recordEmailSkillUse } from "./email-skill";
import { askEmailBodySchema } from "./schema";

const ASK_MAX_OUTPUT_TOKENS = 1024;

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "email.ask" },
  permissions: { chat: ["create"], workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  // The Outlook add-in's question box; agents read mail and matters through
  // their own tools.
  mcp: { type: "internal", reason: "native_tool_ui" },
  body: askEmailBodySchema,
  requiresUsage: { actionType: "chat", modelTask: EMAIL_GENERATION_TASK },
  aggregateMutation: {
    type: "independent",
    reason:
      "Generates an answer and records usage and any skill read independently, with no cross-row invariant.",
  },
} satisfies HandlerConfig;

const isEntityHit = (hit: GlobalSearchHit): hit is EntityGlobalSearchHit =>
  isEntityKind(hit.type);

/** A matter document the question may draw on, numbered for citation. */
export type AskPassage = EmailAskPassage & { hit: EntityGlobalSearchHit };

/** The fields of a matter search context a passage reads. */
type MatterSearchContext = Pick<EmailAskPassage, "content" | "title"> & {
  hit: GlobalSearchHit;
};

/**
 * The matter's own documents among the search contexts, numbered from 1 in
 * rank order. Contacts, case law and the matter record itself are left out:
 * an answer about an email cites the matter's files.
 */
export const toAskPassages = (
  contexts: readonly MatterSearchContext[],
  workspaceId: SafeId<"workspace">,
): AskPassage[] =>
  contexts
    .flatMap((context) =>
      isEntityHit(context.hit) && context.hit.workspaceId === workspaceId
        ? [{ content: context.content, hit: context.hit, title: context.title }]
        : [],
    )
    .map((passage, index) => ({ ...passage, number: index + 1 }));

/** The passages the answer cites, in the order it first cites them. */
export const citedSources = (
  answer: string,
  passages: readonly AskPassage[],
): OutlookAIAskSource[] =>
  citedPassageNumbers(answer, passages.length).flatMap((number) => {
    const passage = passages.at(number - 1);
    return passage === undefined
      ? []
      : [
          {
            number,
            entityId: passage.hit.entityId,
            workspaceId: passage.hit.workspaceId,
            fieldId: passage.hit.fileFieldId,
            title: passage.title,
          },
        ];
  });

/**
 * A plain-text answer to a question about the email in the request. With a
 * matter named, the matter's best search results for the question, read
 * through the search summary's own retrieval and the caller's access, travel
 * with the email and the answer cites them.
 */
export const createAskEmail = (
  completionDeps?: EmailCompletionDeps,
  search = loadMatterSearchContexts,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      actionSignal,
      body,
      getWorkspaceAccess,
      modelAdmission,
      recordAuditEvent,
      request,
      safeDb,
      scopedDb,
      session,
      user,
      getOrgAISettings,
    }) {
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

      const organizationId = session.activeOrganizationId;
      const workspaceId = yield* resolveEmailWorkspace(
        body,
        getWorkspaceAccess,
      );
      const skill = yield* Result.await(
        loadEmailSkill({
          organizationId,
          recordAuditEvent,
          safeDb,
          selectionId: body.skill,
          userId: user.id,
          workspaceId,
        }),
      );
      let passages: AskPassage[] = [];
      // A skill alone uses the email, with the matter only for access.
      if (workspaceId !== null && body.question !== "") {
        // The search applies the caller's token scopes: a token without matter
        // read access finds no documents, and the answer reads the email alone.
        const contexts = yield* Result.await(
          search({
            accessibleWorkspaceIds: [workspaceId],
            grantedScopes: session.grantedScopes,
            organizationId,
            query: body.question,
            scopedDb,
            userId: user.id,
            workspaceId,
          }),
        );
        passages = toAskPassages(contexts, workspaceId);
      }

      const admission = configuredModelAdmission({ modelAdmission });
      const { text: answer, ranOn } = yield* Result.await(
        generateEmailText({
          completion: (completionDeps ?? customerCompletionDeps)(safeDb),
          request: {
            system: EMAIL_ASK_SYSTEM_PROMPT,
            message: buildEmailAskMessage({ body, passages, skill }),
            maxOutputTokens: ASK_MAX_OUTPUT_TOKENS,
            failureMessage: "Could not answer the question. Please try again.",
          },
          admission,
          organizationId,
          userId: user.id,
          orgAIConfig,
          orgAIConfigStatus,
          managedAIResidency,
          caching: resolveCaching({
            promptCachingEnabled,
            task: EMAIL_GENERATION_TASK,
            scopeKey: null,
          }),
          analytics: createTanStackAIAnalyticsCallbacks({
            dataClass: "customer",
            usageMetering: {
              actionType: "chat",
              organizationId,
              safeDb,
              serviceTier: "standard",
              userId: user.id,
              workspaceId: workspaceId ?? noMatter("unscoped_request"),
            },
            feature: "email.ask",
            modelTask: EMAIL_GENERATION_TASK,
            orgAIConfig,
            modelTier: admission.modelTier,
            properties: {
              organization_id: organizationId,
              passage_count: String(passages.length),
            },
            traceId: Bun.randomUUIDv7(),
          }),
          abortSignal: actionSignal ?? request.signal,
          deadlineMs: yield* budget.remaining(),
          tenantWorkspaceIds: workspaceId === null ? [] : [workspaceId],
        }),
      );

      yield* Result.await(
        budget.finish(
          async () =>
            await recordEmailSkillUse({
              organizationId,
              safeDb,
              skill,
              userId: user.id,
            }),
        ),
      );

      return Result.ok({
        answer,
        sources: citedSources(answer, passages),
        ranOn,
      } satisfies OutlookAIAskResponse);
    },
  );

export default createAskEmail();
