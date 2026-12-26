import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  ABSENT_AI_CONFIG_REVISION,
  UNREADABLE_AI_CONFIG_REVISION,
} from "@stll/api-contract/organization-ai-config";
import { sha256Hex } from "@stll/sha256/bun";

import { organizationSettings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { isStoredAIConfigReadable } from "@/api/lib/ai-config-crypto";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { revisionSchema } from "./letterhead/common";

/**
 * The `revision` a change names. A page from before changes named one sends
 * none: the stand-in matches no stored state, so it is answered as any other
 * stale change is, with the request to reload.
 */
export const aiConfigRevisionSchema = v.fallback(revisionSchema, "");

/**
 * Names the stored AI configuration, or its absence, for a client that will
 * save over it. Every save encrypts under a new random initialization vector
 * and a removal clears it, so the vector alone tells two stored states apart.
 * The digest keeps the vector on the server; neither a provider key nor the
 * ciphertext is part of it. The row's `updatedAt` would not do: every other
 * organization setting moves it.
 *
 * Without `CONTENT_ENCRYPTION_KEY`, which only a local stack may run without,
 * the vector is a constant: every stored state then has the same revision.
 */
export const aiConfigRevision = (
  aiConfigIv: Buffer | null | undefined,
): string =>
  aiConfigIv === null || aiConfigIv === undefined
    ? ABSENT_AI_CONFIG_REVISION
    : sha256Hex(aiConfigIv);

/**
 * What the organization stores, read under its settings row lock. Only
 * `lockAIConfig` makes one, so holding it proves the lock was taken.
 */
class LockedAIConfig {
  readonly #organizationId: SafeId<"organization">;
  readonly revision: string;

  constructor(organizationId: SafeId<"organization">, revision: string) {
    this.#organizationId = organizationId;
    this.revision = revision;
  }

  get organizationId() {
    return this.#organizationId;
  }
}

type LockAIConfigOptions = { organizationId: SafeId<"organization"> };

/** Lock the organization's settings for a save and name what they store. */
export const lockAIConfig = async (
  tx: Transaction,
  { organizationId }: LockAIConfigOptions,
): Promise<Result<LockedAIConfig, HandlerError>> => {
  const acquired = await withAggregateRowQuery({
    aggregate: "organizationSettings",
    id: organizationId,
    tx,
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          organizationId: organizationSettings.organizationId,
          aiConfigEncrypted: organizationSettings.aiConfigEncrypted,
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
  const { aiConfigEncrypted, aiConfigIv } = row;
  const readable =
    (aiConfigEncrypted === null && aiConfigIv === null) ||
    (await isStoredAIConfigReadable(
      organizationId,
      aiConfigEncrypted,
      aiConfigIv,
    ));
  return Result.ok(
    new LockedAIConfig(
      organizationId,
      readable ? aiConfigRevision(aiConfigIv) : UNREADABLE_AI_CONFIG_REVISION,
    ),
  );
};

type StoreAIConfigOptions = {
  locked: LockedAIConfig;
  /** The revision the member's change was made from. */
  revision: string;
  /** The encrypted configuration, or null to remove the stored one. */
  next: { ciphertext: Buffer; iv: Buffer } | null;
  audit: {
    recordAuditEvent: AuditRecorder;
    metadata: NonNullable<AuditEvent["metadata"]>;
  };
};

/**
 * The only write of the stored AI configuration: it replaces or removes the
 * whole of it, so it takes the lock and the revision the change was made from.
 * The caller refuses a stale revision before it gets here.
 */
export const storeAIConfig = async (
  tx: Transaction,
  { locked, revision, next, audit }: StoreAIConfigOptions,
): Promise<{ revision: string }> => {
  if (locked.revision !== revision) {
    panic("A stale AI configuration change must be refused before its write");
  }
  await tx
    .update(organizationSettings)
    .set({
      aiConfigEncrypted: next?.ciphertext ?? null,
      aiConfigIv: next?.iv ?? null,
      updatedAt: new Date(),
    })
    .where(eq(organizationSettings.organizationId, locked.organizationId));
  await audit.recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: locked.organizationId,
    metadata: audit.metadata,
  });
  return { revision: aiConfigRevision(next?.iv) };
};
