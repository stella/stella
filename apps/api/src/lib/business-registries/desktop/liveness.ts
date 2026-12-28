import { and, eq } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { apikey } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  DESKTOP_REGISTRY_KEY_CONFIG,
  parseDesktopRegistryMetadata,
} from "@/api/lib/business-registries/desktop/config";
import { desktopRegistryKeyOrganizationScope } from "@/api/lib/business-registries/desktop/scope";

type DesktopKey = {
  readonly keyId: string;
  readonly userId: SafeId<"user">;
  readonly organizationId: SafeId<"organization">;
  /** The device key the credential is bound to. */
  readonly deviceJkt: string;
};

/** A credential as stored; null once its row is gone. */
type StoredDesktopKey = Pick<
  typeof apikey.$inferSelect,
  "configId" | "enabled" | "expiresAt" | "metadata" | "referenceId"
> | null;

/**
 * A credential is live while it is enabled, never expired, inside its
 * inactivity window, and still bound to the same account, organization and
 * device key. Rotation keeps the key id, so a long-lived connection stays live
 * across it; every revocation path disables the key, so each ends it.
 */
export const isDesktopKeyLive = (
  { userId, organizationId, deviceJkt }: Omit<DesktopKey, "keyId">,
  stored: StoredDesktopKey,
  now: Date,
): boolean => {
  if (
    stored?.enabled !== true ||
    stored.configId !== DESKTOP_REGISTRY_KEY_CONFIG ||
    stored.referenceId !== userId ||
    stored.expiresAt !== null
  ) {
    return false;
  }
  const metadata = parseDesktopRegistryMetadata(stored.metadata);
  return (
    metadata.success &&
    metadata.output.deviceJkt === deviceJkt &&
    metadata.output.organizationId === organizationId &&
    Temporal.Instant.from(metadata.output.inactivityExpiresAt)
      .epochMilliseconds > now.getTime()
  );
};

/** What `isDesktopKeyLive` reads of a credential. */
export const DESKTOP_KEY_LIVENESS_COLUMNS = {
  configId: apikey.configId,
  enabled: apikey.enabled,
  expiresAt: apikey.expiresAt,
  metadata: apikey.metadata,
  referenceId: apikey.referenceId,
};

/** Whether a desktop credential still authorizes what it opened. */
export type DesktopKeyLiveness = (
  key: DesktopKey,
  now: Date,
) => Promise<boolean>;

export const desktopKeyLiveness =
  (db: Pick<Transaction, "select">): DesktopKeyLiveness =>
  async (desktopKey: DesktopKey, now: Date) => {
    const [stored] = await db
      .select(DESKTOP_KEY_LIVENESS_COLUMNS)
      .from(apikey)
      .where(
        and(
          eq(apikey.id, desktopKey.keyId),
          desktopRegistryKeyOrganizationScope(desktopKey.organizationId),
        ),
      )
      .limit(1);
    return isDesktopKeyLive(desktopKey, stored ?? null, now);
  };
