import { Result } from "better-result";

import {
  decisionHeadnoteLine,
  type DecisionTextWithheldReason,
} from "@stll/api-contract/case-law-text-field";

import { suggestResearchColumnPromptBodySchema } from "@/api/handlers/case-law/research/schema";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readPublicDecisionSummaries } from "@/api/lib/case-law/decision-summaries";
import {
  type ColumnPromptCompletionDeps,
  suggestColumnPrompt,
  type SuggestPromptDecisionSample,
} from "@/api/lib/properties/column-prompt-suggestion";

type DecisionSampleSource = {
  caseNumber: string;
  court: string;
  decisionDate: string | null;
  headnote: Parameters<typeof decisionHeadnoteLine>[0];
  textWithheldReason: DecisionTextWithheldReason | null;
};

export const decisionSampleForPrompt = ({
  caseNumber,
  court,
  decisionDate,
  headnote,
  textWithheldReason,
}: DecisionSampleSource): SuggestPromptDecisionSample => ({
  caseNumber,
  court,
  decisionDate,
  headnote:
    textWithheldReason === null ? decisionHeadnoteLine(headnote) || null : null,
});

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "properties.suggest-prompt" },
  description:
    "Draft or refine a question column's wording with the model, from the " +
    "answer kind, a free-text instruction, the question as it stands, and " +
    "the search the column is being added to. The named decisions are read " +
    "through the public gate and only their published headnotes ground the " +
    "wording. Returns one single-line question of at most 280 characters " +
    "and stores nothing. Consumes AI usage.",
  // The grant the column itself carries: one capability, one AI spend, and a
  // reader who may not author a column has no draft to write.
  permissions: { caseLawResearch: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "search_ui" },
  body: suggestResearchColumnPromptBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
const createSuggestResearchColumnPrompt = (
  completionDeps: ColumnPromptCompletionDeps = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      modelAdmission,
      body,
      request,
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

      // The grounding is read here, never sent: the client names decisions and
      // the server quotes them only if this read returns them. A decision the
      // gate withholds — unknown id, or a source whose terms forbid
      // redistribution — is simply absent from the sample.
      const readable = yield* Result.await(
        Result.tryPromise(
          async () =>
            await readPublicDecisionSummaries({
              caseLawDb: caseLawPublicReadDb,
              decisionIds: [...new Set(body.decisionIds)],
            }),
        ),
      );
      // Two named ids of one decision (an absorbed row and the decision it
      // went into) are one sample.
      const samples: SuggestPromptDecisionSample[] = [
        ...new Map(
          readable.map((decision) => [decision.id, decision]),
        ).values(),
      ].map(decisionSampleForPrompt);

      return await suggestColumnPrompt({
        completion: completionDeps(safeDb),
        admission: configuredModelAdmission({ modelAdmission }),
        draft: {
          // A question column has no heading beside its question, so the
          // wording is the name the suggestion refines; there is no second
          // draft field to carry.
          name: body.question,
          contentType: body.answerKind,
          options: body.options?.map((option) => option.value),
          currentPrompt: undefined,
          instruction: body.instruction,
        },
        context: {
          kind: "case-law",
          country: body.country,
          query: body.query,
          filters: {
            court: body.filters.court,
            decisionType: body.filters.decisionType,
            dateFrom: body.filters.dateFrom,
            dateTo: body.filters.dateTo,
            language: body.filters.language,
          },
          samples,
        },
        organizationId: session.activeOrganizationId,
        userId: user.id,
        orgAIConfig,
        managedAIResidency,
        promptCachingEnabled,
        safeDb,
        abortSignal: request.signal,
      });
    },
  );

export default createSuggestResearchColumnPrompt();
