import { panic, Result, TaggedError } from "better-result";

import { declareFingerprintFields } from "@stll/errors";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { AIRequestServiceTier } from "@/api/lib/ai-config";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { memberAIAccessError } from "@/api/lib/ai-config-response";
import type { SafeId } from "@/api/lib/branded-types";
import { hasCurrentActiveWorkspaceMemberPermission } from "@/api/lib/db/member-authority";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  isDeferredServiceTierAvailableForTask,
  requireTanStackAIAvailableForTask,
} from "@/api/lib/tanstack-ai-models";

/** Why a person may not start an extraction, as its failed run records it. */
export const EXTRACTION_START_REFUSAL = {
  matterAccess: "ExtractionStartMatterAccess",
  aiAccess: "ExtractionStartAIAccess",
  serviceTier: "ExtractionStartServiceTier",
} as const;

export class ExtractionStartRefusedError extends TaggedError(
  "ExtractionStartRefusedError",
)<{
  message: string;
  reason: (typeof EXTRACTION_START_REFUSAL)[keyof typeof EXTRACTION_START_REFUSAL];
  /** What a request answers. */
  answer: HandlerError;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const refused = (
  reason: ExtractionStartRefusedError["reason"],
  answer: HandlerError,
) =>
  Result.err(
    new ExtractionStartRefusedError({
      message: answer.message,
      reason,
      answer,
    }),
  );

type ExtractionStartIdentity = {
  organizationId: SafeId<"organization">;
  serviceTier: AIRequestServiceTier;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/**
 * Proof that one person may start an extraction in one matter. The class stays
 * in this module, so `authorizeExtractionStart` is the only source, and the
 * person and the matter are read from its private field: neither a look-alike
 * nor a changed copy says anything.
 */
class GrantedExtractionStart {
  readonly #identity: Readonly<ExtractionStartIdentity>;

  constructor(identity: ExtractionStartIdentity) {
    this.#identity = { ...identity };
  }

  static identityOf(
    authority: GrantedExtractionStart,
  ): Readonly<ExtractionStartIdentity> {
    return #identity in authority
      ? authority.#identity
      : panic("An extraction start needs its granted authority");
  }
}

export type ExtractionStartAuthority = GrantedExtractionStart;

/** Whom and which matter the authority was granted for. */
export const extractionStartIdentity = (authority: ExtractionStartAuthority) =>
  GrantedExtractionStart.identityOf(authority);

type AuthorizeExtractionStartOptions = ExtractionStartIdentity & {
  db: ScopedDb;
  getOrgAISettings: () => Promise<OrgSettingsForAuth>;
};

/**
 * Whether this person may start an extraction in this matter now. The request
 * that starts one, the start that waited behind another run and the starts the
 * workers make themselves all ask here, before they write anything.
 */
export const authorizeExtractionStart = async ({
  db,
  getOrgAISettings,
  organizationId,
  serviceTier,
  userId,
  workspaceId,
}: AuthorizeExtractionStartOptions): Promise<
  Result<ExtractionStartAuthority, ExtractionStartRefusedError>
> => {
  // The organization's access state and the matter's status are part of it.
  const allowed = await db(
    async (tx) =>
      await hasCurrentActiveWorkspaceMemberPermission({
        db: tx,
        organizationId,
        userId,
        workspaceId,
        permissions: { workspace: ["update"] },
      }),
  );
  if (!allowed) {
    return refused(
      EXTRACTION_START_REFUSAL.matterAccess,
      new HandlerError({ status: 403, message: "Forbidden" }),
    );
  }
  const { orgAIConfig, orgAIConfigStatus } = await getOrgAISettings();
  const accessError = memberAIAccessError(orgAIConfigStatus);
  if (accessError) {
    return refused(EXTRACTION_START_REFUSAL.aiAccess, accessError);
  }
  // Every extraction a run makes is a request on the PDF task, which an
  // organization may leave without a model: refuse before any item runs.
  const available = requireTanStackAIAvailableForTask({
    configStatus: orgAIConfigStatus,
    orgConfig: orgAIConfig,
    task: "pdf",
    dataClass: "customer",
  });
  if (Result.isError(available)) {
    return refused(EXTRACTION_START_REFUSAL.aiAccess, available.error);
  }
  if (
    serviceTier === "flex" &&
    !isDeferredServiceTierAvailableForTask("pdf", orgAIConfig)
  ) {
    return refused(
      EXTRACTION_START_REFUSAL.serviceTier,
      new HandlerError({
        status: 400,
        code: "workflow_service_tier_unavailable",
        message:
          "Reduced-credit workflow extraction is not available for the configured AI provider.",
      }),
    );
  }
  return Result.ok(
    new GrantedExtractionStart({
      organizationId,
      serviceTier,
      userId,
      workspaceId,
    }),
  );
};
