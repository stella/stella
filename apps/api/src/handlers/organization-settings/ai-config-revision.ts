import { Result } from "better-result";

import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";
import { sha256Hex } from "@stll/sha256/bun";

import { organizationSettings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * Names the stored AI configuration, or its absence, for a client that will
 * save over it. Every save encrypts under a new random initialization vector
 * and a removal clears it, so the vector alone tells two stored states apart.
 * The digest keeps the vector on the server; neither a provider key nor the
 * ciphertext is part of it. The row's `updatedAt` would not do: every other
 * organization setting moves it.
 */
export const aiConfigRevision = (
  aiConfigIv: Buffer | null | undefined,
): string =>
  aiConfigIv === null || aiConfigIv === undefined
    ? ABSENT_AI_CONFIG_REVISION
    : sha256Hex(aiConfigIv);

type LockAIConfigOptions = { organizationId: SafeId<"organization"> };

/** Lock the organization's settings for a save and name what they store. */
export const lockAIConfig = async (
  tx: Transaction,
  { organizationId }: LockAIConfigOptions,
): Promise<Result<{ revision: string }, HandlerError>> => {
  const acquired = await withAggregateRowQuery({
    aggregate: "organizationSettings",
    id: organizationId,
    tx,
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          organizationId: organizationSettings.organizationId,
          aiConfigIv: organizationSettings.aiConfigIv,
        })
        .from(organizationSettings),
  });
  const row = acquired.rows.at(0);
  if (row === undefined) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Organization settings not found. Reload and try again.",
      }),
    );
  }
  return Result.ok({ revision: aiConfigRevision(row.aiConfigIv) });
};
