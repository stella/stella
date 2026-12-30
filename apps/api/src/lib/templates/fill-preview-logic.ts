import type { Result as ResultType } from "better-result";
/**
 * `templates.fills.preview`'s fill logic, factored out of the endpoint module
 * (`handlers/templates/fills/preview.ts`) so that module can keep to one
 * default `{ config, handler }` export while this stays directly testable.
 */
import { Result } from "better-result";

import type { ResolvedAiCondition } from "@stll/docx-engine/resolve-ai-conditions";
import type {
  ExtractedParagraph,
  TemplateStructureError,
} from "@stll/docx-engine/types";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import type { MemberCallsDeps } from "@/api/lib/ai-execution/member-action";
import type { MemberCaller } from "@/api/lib/auth/member-caller";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import type { ClauseDirectiveWarning } from "@/api/lib/clauses/clause-directives";
import type { TemplateSkillAccess } from "@/api/lib/docx/ai-skill-tools";
import { extractDocxDocument } from "@/api/lib/docx/extract-text";
import type { AiFieldError } from "@/api/lib/docx/resolve-ai-fields";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FillModelTimeOf } from "@/api/lib/templates/fill-request-time";
import { containsNull } from "@/api/lib/templates/template-data";
import {
  fillTemplateDocx,
  loadStoredTemplateSource,
} from "@/api/lib/templates/template-fill-service";
import { buildTemplateFillAiWiring } from "@/api/lib/templates/template-fill-usage";

export type FillPreviewLogicProps = {
  templateSkills: TemplateSkillAccess;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  templateId: SafeId<"template">;
  body: { values: Record<string, unknown>; applyLetterhead?: boolean };
  /** The request's own settings read, where it has one. */
  getOrgAISettings?: MemberCaller["getOrgAISettings"] | undefined;
  /** The AI action owner's collaborators; the running service's when omitted. */
  completionDeps?: ((safeDb: SafeDb) => MemberCallsDeps) | undefined;
  /** What the fill's model work has of its request. */
  modelTime?: FillModelTimeOf | undefined;
};

/** What the preview renders: the filled text plus the same diagnostics a
 *  download reports. */
type FillPreviewResult = {
  paragraphs: ExtractedParagraph[];
  charCount: number;
  unmatchedPlaceholders: string[];
  unusedValues: string[];
  clauseWarnings: ClauseDirectiveWarning[];
  structureErrors: TemplateStructureError[];
  /** AI-drafted fields the model could not complete; their markers are
   *  unfilled in the preview above. */
  aiFieldErrors: AiFieldError[];
  /** What each AI-decided condition was settled on, and by whom, so the form
   *  can show the answer behind an included or excluded block. */
  conditionDecisions: ResolvedAiCondition[];
};

/** `templates.fills.preview`'s fill logic: the shared fill pipeline in its
 *  `"allow-partial"` mode, returning the rendered paragraphs and diagnostics
 *  for a live preview instead of a downloadable file. The error status is
 *  annotated because the branches below would otherwise infer as a union of
 *  differently-parameterised `HandlerError`s the caller cannot consume. */
export const fillPreviewLogic = async ({
  templateSkills,
  safeDb,
  scopedDb,
  organizationId,
  userId,
  templateId,
  body: { values: parsed, applyLetterhead },
  getOrgAISettings,
  completionDeps,
  modelTime,
}: FillPreviewLogicProps): Promise<
  ResultType<FillPreviewResult, HandlerError>
> => {
  if (Object.values(parsed).some(containsNull)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "'values' must not contain null values.",
      }),
    );
  }

  const loaded = await loadStoredTemplateSource({
    templateId,
    organizationId,
    scopedDb,
  });
  if (Result.isError(loaded)) {
    return Result.err(loaded.error);
  }
  const source = loaded.value;

  const result = await fillTemplateDocx({
    source,
    values: parsed,
    applyLetterhead,
    scopedDb,
    organizationId,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    // Live preview: the values are typically still in progress (the person is
    // mid-typing in the fill form), so partial values are explicitly allowed
    // here — the one deliberate exception to the required-fields gate every
    // other fill boundary (download, chat/MCP tool, workspace persistence)
    // enforces. Everything else, AI drafting included, runs exactly as it does
    // on download, so the preview shows what a download would produce.
    requiredFields: "allow-partial",
    ...buildTemplateFillAiWiring({
      templateSkills,
      organizationId,
      userId,
      safeDb,
      scopedDb,
      feature: "templates.fill_preview",
      documentLanguages: source.documentLanguages,
      modelTime,
      getOrgAISettings,
      completionDeps,
    }),
  });

  if ("requiredFieldsRejection" in result) {
    // Unreachable under "allow-partial": the gate reports nothing. Surfaced
    // rather than dropped so the union stays exhaustively handled.
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Missing required template values: ${result.requiredFieldsRejection
          .map((field) => field.label ?? field.path)
          .join(", ")}`,
        requiredFields: result.requiredFieldsRejection,
      }),
    );
  }
  if ("usageRejection" in result) {
    return Result.err(result.usageRejection);
  }
  if ("error" in result) {
    return Result.err(
      result.storedTemplateError ??
        new HandlerError({ status: 400, message: result.error }),
    );
  }

  const { paragraphs, charCount } = await extractDocxDocument(result.file);

  return Result.ok({
    paragraphs,
    charCount,
    unmatchedPlaceholders: result.unmatchedPlaceholders,
    unusedValues: result.unusedValues,
    clauseWarnings: result.clauseWarnings,
    structureErrors: result.structureErrors,
    aiFieldErrors: result.aiFieldErrors,
    conditionDecisions: result.conditionDecisions,
  });
};
