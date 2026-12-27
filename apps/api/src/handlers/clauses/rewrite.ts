import { Result } from "better-result";
/**
 * AI assist for clause authoring: revise a clause body's prose in place,
 * guided by the clause's usage notes and a free-text instruction from the
 * user. Stateless — the body is supplied in the request, so it works for an
 * unsaved (new) clause as well as an existing one; nothing is persisted, the
 * caller applies the returned body in the editor and saves through the normal
 * update path.
 *
 * The model never emits structure: it returns revised text per editable
 * (non-directive) paragraph keyed by index, and we swap only that text. Lists,
 * headings, paragraph order, and every `{{ }}` directive stay exactly as
 * authored. Reuses the `generateTanStackObjectForTask` structured-output
 * pattern (see suggest-template-fields).
 */
import * as v from "valibot";

import type { OwnedResult } from "@stll/api-contract/ai-execution";

import type { SafeDb } from "@/api/db/safe-db-types";
import { resolveCaching } from "@/api/lib/ai-config";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerObjectDeps,
  generateCustomerObject,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { clauseBodySchema } from "@/api/lib/clauses/body-schema";
import type { ClauseBody } from "@/api/lib/clauses/types";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import { requestTimeoutFor } from "@/api/lib/load/request-time-limits";
import {
  type DocumentPrompt,
  documentPrompt,
  promptDirective,
} from "@/api/lib/prompt-safety";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import { noMatter } from "@/api/lib/usage/usage-attribution";

const REWRITE_TIMEOUT_MS = 45_000;

const rewriteClauseBodySchema = v.object({
  body: clauseBodySchema,
  instruction: v.pipe(v.string(), v.minLength(1), v.maxLength(2000)),
  usageNotes: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(2000)))),
  title: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(256)))),
});

// strictObject + required (not optional): OpenAI strict structured output
// rejects objects without `additionalProperties: false` / missing-from-required
// properties. The model returns revised text per editable paragraph index.
/** Read by the structured-output role contract test. @public */
export const rewriteOutputSchema = v.strictObject({
  paragraphs: v.array(
    v.strictObject({
      index: v.number(),
      text: v.string(),
    }),
  ),
});

const SYSTEM_PROMPT =
  "You revise the prose of a legal clause in place. You preserve its meaning, " +
  "structure, and every {{ }} template marker verbatim, changing only the " +
  "wording as instructed. You never invent facts or add placeholders.";

type BuildPromptArgs = {
  numbered: string;
  instruction: string;
  usageNotes?: string | null | undefined;
  title?: string | null | undefined;
};

const buildPrompt = ({
  numbered,
  instruction,
  usageNotes,
  title,
}: BuildPromptArgs): DocumentPrompt => {
  const context: string[] = [];
  if (title) {
    context.push(`Clause title: ${title}`);
  }
  if (usageNotes) {
    context.push(
      `Usage notes (when and how this clause is used): ${usageNotes}`,
    );
  }
  const prefix = context.length > 0 ? `${context.join("\n")}\n\n` : "";
  return documentPrompt`${prefix}Revise the clause below according to this instruction:
${promptDirective(instruction)}

Return revised text ONLY for the numbered paragraphs you actually change, each as { index, text } reusing the SAME index. Omit paragraphs you leave unchanged. Keep every {{ ... }} marker verbatim, and do not add or remove paragraphs.

Paragraphs:
${numbered}`;
};

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "clauses.rewrite" },
  description:
    "Rewrite the prose of a clause body with the model, following a " +
    "free-text instruction plus the clause title and usage notes when " +
    "supplied. The body goes in and the revised body comes back, so this " +
    "works on an unsaved draft as well; nothing is stored. The model is " +
    "instructed to keep paragraph order, lists, and every {{ }} template " +
    "marker, and to change ordinary paragraph text only, but the result is " +
    "not verified against the original, so review a rewrite before saving " +
    "one that carries markers. A changed paragraph loses its inline " +
    "formatting. Consumes AI usage.",
  permissions: { clause: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(REWRITE_TIMEOUT_MS),
  realtime: noResourceSetUpdates(
    "The revised body goes back to the caller and nothing is stored until the clause is saved.",
  ),
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: true,
  },
  body: rewriteClauseBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

// A rewrite says where it ran; a clause with nothing to rewrite ran nowhere.
type ClauseRewriteResult =
  OwnedResult<{ body: ClauseBody }> | { body: ClauseBody; ranOn?: never };

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createRewriteClause = (
  completionDeps: (
    safeDb: SafeDb,
  ) => CustomerCompletionDeps &
    Partial<
      Pick<CustomerObjectDeps, "generateObject">
    > = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      modelAdmission,
      session,
      body,
      request,
      safeDb,
      user,
      getOrgAISettings,
    }) {
      const budget = createRequestBudget({
        workMs: REWRITE_TIMEOUT_MS,
        signal: request.signal,
      });
      const { managedAIResidency, orgAIConfig, orgAIConfigStatus } =
        aiWorkSettings(await getOrgAISettings());

      const organizationId = session.activeOrganizationId;

      // Editable paragraphs = non-directive with non-empty text; directives and
      // blank spacers are never sent and never changed.
      const editable = body.body.flatMap((paragraph, index) =>
        paragraph.isDirective === true || paragraph.text.trim() === ""
          ? []
          : [{ index, text: paragraph.text }],
      );

      if (editable.length === 0) {
        return Result.ok<ClauseRewriteResult>({ body: body.body });
      }

      const numbered = editable.map((p) => `[${p.index}] ${p.text}`).join("\n");

      const aiAnalytics = createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId,
          safeDb,
          serviceTier: "standard",
          userId: user.id,
          workspaceId: noMatter("organization"),
        },
        feature: "clauses.rewrite",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
        properties: { organization_id: organizationId },
        traceId: Bun.randomUUIDv7(),
      });

      const deadlineMs = yield* budget.remaining();
      const output = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await generateCustomerObject(
              {
                userId: user.id,
                dataClass: "customer",
                admission: configuredModelAdmission({ modelAdmission }),
                task: "short-text",
                orgAIConfig,
                orgAIConfigStatus,
                storedChat: null,
                managedAIResidency,
                organizationId,
                // Root-scoped handler: no workspace id is available here.
                tenantWorkspaceIds: [],
                analytics: aiAnalytics,
                caching: resolveCaching({
                  promptCachingEnabled: false,
                  task: "short-text",
                  scopeKey: organizationId,
                }),
                system: SYSTEM_PROMPT,
                prompt: buildPrompt({
                  numbered,
                  instruction: body.instruction,
                  usageNotes: body.usageNotes,
                  title: body.title,
                }) satisfies DocumentPrompt,
                outputSchema: rewriteOutputSchema,
                serviceTier: "standard",
                deadlineMs,
              },
              {
                generateObject: async (cloud) =>
                  await generateTanStackObjectForTask(cloud),
                ...completionDeps(safeDb),
              },
            ),
          catch: (cause) => {
            aiAnalytics.captureError(cause);
            if (cause instanceof ActionUnavailableError) {
              return cause;
            }
            return new HandlerError({
              status: 502,
              code: "internal_error",
              message: "AI rewrite failed",
              cause,
            });
          },
        }),
      );

      const revisions = new Map(
        output.object.paragraphs.map((p) => [p.index, p.text.trim()]),
      );

      // Swap only the prose of returned, editable paragraphs. Changed paragraphs
      // collapse to a single run (inline bold/italic is lost on those — an
      // accepted trade-off; structure, lists, and directives are untouched).
      const revisedBody: ClauseBody = body.body.map((paragraph, index) => {
        const text = revisions.get(index);
        if (
          text === undefined ||
          text === "" ||
          paragraph.isDirective === true
        ) {
          return paragraph;
        }
        return { ...paragraph, text, runs: [{ text }] };
      });

      return Result.ok<ClauseRewriteResult>({
        body: revisedBody,
        ranOn: ranOnOf(output.execution),
      });
    },
  );

export default createRewriteClause();
