import * as v from "valibot";

import { isFieldPath } from "@stll/template-conditions";
/**
 * The model half of AI template preparation: given a (typically filled)
 * document's plain text, ask the model which values should become fillable
 * fields. Pairs with `applyFieldSuggestions`, which deterministically rewrites
 * the document from the returned suggestions.
 *
 * Uses the same structured-output pattern as workflow generation
 * (`generateTanStackObjectForTask`). An empty list means the model looked and
 * found nothing to suggest; a call failure (BYOK misconfiguration, provider
 * outage, timeout) instead rejects. `suggestTemplateFields` is the throwing
 * primitive for a caller that wants the failure surfaced
 * (`templates/fields/suggest.ts`); `suggestTemplateFieldsOrEmpty` wraps it for the one
 * caller that wants the documented degrade-to-empty-and-fall-back-to-plain-
 * `{{marker}}`-discovery behaviour (`prepare.ts`), capturing the failure
 * first so it is not silent.
 */

import type { SafeDb } from "@/api/db/safe-db-types";
import { type OrgAIConfig, resolveCaching } from "@/api/lib/ai-config";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import {
  type CustomerCompletionDeps,
  type CustomerObjectDeps,
  generateCustomerObject,
} from "@/api/lib/ai-execution/customer-completion";
import type { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import type { FieldSuggestion } from "@/api/lib/docx/apply-field-suggestions";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  documentJson,
  type DocumentPrompt,
  documentPrompt,
  promptDirective,
} from "@/api/lib/prompt-safety";
import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";

/** How long the model has for one document's fields. */
export const SUGGEST_TIMEOUT_MS = 45_000;

// strictObject + nullable (not object/optional): OpenAI's strict structured
// output rejects schema objects without `additionalProperties: false` and any
// property missing from `required` — so optionals must be required-but-nullable
// ("Invalid schema for response_format" — fails on gpt-* fast models otherwise).
export const fieldSuggestionsSchema = v.strictObject({
  suggestions: v.array(
    v.strictObject({
      literalText: v.string(),
      fieldPath: v.string(),
      inputType: v.nullable(
        v.picklist(["text", "number", "boolean", "date", "select"]),
      ),
      label: v.nullable(v.string()),
      hint: v.nullable(v.string()),
      exampleValue: v.nullable(v.string()),
      aiPrompt: v.nullable(v.string()),
    }),
  ),
});

const SYSTEM_PROMPT =
  "You convert a filled legal document into a reusable template. You identify " +
  "the values that should become fillable fields and copy their exact text. " +
  "You never invent values or map text that does not appear verbatim.";

const FIELD_SUGGESTION_SPEC = `Identify the values in this document that should become fillable fields — party names, addresses, registration numbers (KRS / NIP / REGON), monetary amounts, dates, the signatory's name and role, and free-text sections such as the scope of a power of attorney.

For each, return:
- literalText: the EXACT text in the document to replace, copied verbatim
- fieldPath: a dot-separated name, e.g. company.name, company.krs, signatory.name, signatory.role, signing_date, scope. Only letters, digits, underscores, dashes and dots — for list positions use dots (attorneys.0.name), NEVER brackets
- inputType: one of text, number, boolean, date, select
- label: a short user-facing question or name for the fill form, in the document's language (e.g. "Company name")
- hint: a short hint for the person filling the field — the expected format or where to find the value (e.g. "10-digit KRS number from the company register"), in the document's language, under 200 characters. Use null when the label is self-explanatory
- exampleValue: a realistic example of the value, copied or derived from the document
- aiPrompt: ONLY for free-text sections that should be drafted by AI at fill time (e.g. the scope of the power of attorney) — an instruction describing what to draft. Use null for ordinary fields.

If the document is bilingual or multi-column (e.g. a two-column table with parallel language versions side by side), the SAME value appears once per language. Return a SEPARATE entry for EACH occurrence, all sharing the SAME fieldPath, each with its own literalText copied verbatim from that language/column — so every column becomes fillable, not just the first. Never leave one language hardcoded while the other is a field.`;

// The model occasionally invents bracket-indexed paths (attorneys[0].name)
// despite the prompt; the marker grammar only knows dotted segments, and
// resolvePath walks numeric segments into arrays, so rewrite [N] -> .N and
// drop any suggestion whose path still falls outside the grammar — an invalid
// path would insert a {{marker}} nothing can highlight, discover, or fill.
const sanitizeFieldPath = (raw: string): string | null => {
  const dotted = raw
    .replaceAll(/\[(?<index>\d+)\]/gu, ".$1")
    .replaceAll(/\.{2,}/gu, ".")
    .replace(/^\./u, "")
    .replace(/\.$/u, "");
  return dotted.length > 0 && isFieldPath(dotted) ? dotted : null;
};

const buildPrompt = (
  documentText: string,
  instructions?: string,
): DocumentPrompt => {
  const extra = instructions
    ? `Additional instructions from the user, follow them:\n${instructions}\n\n`
    : "";
  return documentPrompt`${promptDirective(FIELD_SUGGESTION_SPEC)}\n\n${promptDirective(extra)}Document (JSON string, copy decoded values):\n${documentJson(documentText)}`;
};

/** A model field suggestion plus the proposed fill hint (FieldMeta.hint).
 *  Structurally a FieldSuggestion, so existing consumers keep working;
 *  hint-aware callers persist it into the manifest. */
export type SuggestedTemplateField = FieldSuggestion & {
  hint?: string | undefined;
};

/** Where field suggestions are written: the member's computer or the cloud. */
export type TemplateFieldsCompletionDeps = (
  safeDb: SafeDb,
) => CustomerCompletionDeps &
  Partial<Pick<CustomerObjectDeps, "generateObject">>;

/** The suggested fields, and where they were written. */
export type TemplateFieldSuggestions = {
  suggestions: SuggestedTemplateField[];
  execution: AIExecutionRecord;
};

export const suggestTemplateFields = async ({
  completion,
  deadlineMs,
  documentText,
  instructions,
  orgAIConfig,
  orgAIConfigStatus = ORG_AI_CONFIG_STATUS.ok,
  managedAIResidency,
  organizationId,
  admission,
  aiAnalytics,
  generateObjectForTask,
}: {
  completion: ReturnType<TemplateFieldsCompletionDeps>;
  deadlineMs: number;
  documentText: string;
  instructions?: string | undefined;
  orgAIConfig: OrgAIConfig | null;
  /** Omitted by a chat turn's tool: its turn was admitted with these settings. */
  orgAIConfigStatus?: OrgAIConfigStatus | undefined;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  aiAnalytics: ReturnType<typeof createTanStackAIAnalyticsCallbacks>;
  /** External model-dispatch boundary; supplied by focused integration tests. */
  generateObjectForTask?: typeof generateTanStackObjectForTask | undefined;
}): Promise<TemplateFieldSuggestions> => {
  // No try/catch here: a call failure (BYOK misconfiguration, provider
  // outage, timeout) propagates to the caller, which decides whether to
  // surface it (suggest-fields.ts) or degrade to [] after capturing it
  // (prepare.ts) — see the module doc comment.
  const cloud = generateObjectForTask ?? generateTanStackObjectForTask;
  const answered = await generateCustomerObject(
    {
      userId: admission.userId,
      dataClass: "customer",
      task: "short-text",
      orgAIConfig,
      orgAIConfigStatus,
      storedChat: null,
      managedAIResidency,
      organizationId,
      admission,
      // No workspace id is threaded through this helper's options.
      tenantWorkspaceIds: [],
      analytics: aiAnalytics,
      caching: resolveCaching({
        promptCachingEnabled: false,
        task: "short-text",
        scopeKey: organizationId,
      }),
      system: SYSTEM_PROMPT,
      prompt: buildPrompt(documentText, instructions) satisfies DocumentPrompt,
      outputSchema: fieldSuggestionsSchema,
      deadlineMs,
      serviceTier: "standard",
    },
    {
      // The focused tests' generator stands in for the cloud.
      generateObject: async (options) => await cloud(options),
      ...completion,
    },
  );
  // The schema models "absent" as null (OpenAI strict mode); FieldSuggestion
  // uses optional members.
  const suggestions = answered.object.suggestions.flatMap((s) => {
    const fieldPath = sanitizeFieldPath(s.fieldPath);
    if (fieldPath === null) {
      return [];
    }
    return [
      {
        literalText: s.literalText,
        fieldPath,
        inputType: s.inputType ?? undefined,
        label: s.label ?? undefined,
        hint: s.hint ?? undefined,
        exampleValue: s.exampleValue ?? undefined,
        aiPrompt: s.aiPrompt ?? undefined,
      },
    ];
  });
  return { suggestions, execution: answered.execution };
};

/**
 * Degrade-to-empty wrapper around `suggestTemplateFields` for the one caller
 * that wants that documented fallback (see the module doc comment): a call
 * failure is captured via `aiAnalytics.captureError` and swallowed into an
 * empty list instead of rejecting. A genuine "found nothing" response from
 * the model is already an empty array, so it passes through unchanged.
 */
export const suggestTemplateFieldsOrEmpty = async (
  args: Parameters<typeof suggestTemplateFields>[0],
): Promise<
  ({ status: "ok" } & TemplateFieldSuggestions) | { status: "failed" }
> => {
  try {
    return { status: "ok", ...(await suggestTemplateFields(args)) };
  } catch (error) {
    // Nothing could run it: an empty list would read as a document without
    // fields, so the caller answers with what the member can do.
    if (error instanceof ActionUnavailableError) {
      throw error;
    }
    args.aiAnalytics.captureError(error);
    return { status: "failed" };
  }
};

// `instanceof` on the generic class narrows to `HandlerError<any>`; the
// predicate restores the default parameter.
const isHandlerError = (error: unknown): error is HandlerError =>
  error instanceof HandlerError;

/**
 * A typed 4xx keeps its status and message (curated client conditions such
 * as the BYOK 403). Anything else — including provider-run 502s, whose
 * message is provider-controlled and can echo request content — becomes the
 * generic 500.
 */
export const toSuggestFieldsError = (cause: unknown): HandlerError => {
  if (
    cause instanceof ActionUnavailableError ||
    (isHandlerError(cause) && cause.status < 500)
  ) {
    return cause;
  }
  return new HandlerError({
    status: 500,
    message: "Failed to suggest template fields",
    cause,
  });
};
