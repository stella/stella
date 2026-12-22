import { eq, exists, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { organizationSettings } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  hasReadableLibraryEdition,
  readableLibraryEdition,
} from "@/api/lib/library/library-reads";

type LoadTurnOrganizationOptions = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
};

/**
 * What a chat turn needs to know about its organization. Every send waits for
 * this read, so the library check is part of the settings statement; only an
 * organization that has saved no settings takes a second one.
 */
export const loadTurnOrganization = async ({
  organizationId,
  safeDb,
}: LoadTurnOrganizationOptions) =>
  await safeDb(async (tx) => {
    const [settings] = await tx
      .select({
        practiceJurisdictions: organizationSettings.practiceJurisdictions,
        nativeToolOverrides: organizationSettings.nativeToolOverrides,
        libraryReadable: sql<boolean>`${exists(readableLibraryEdition(tx, organizationId))}`,
      })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, organizationId))
      .limit(1);
    return (
      settings ?? {
        practiceJurisdictions: null,
        nativeToolOverrides: null,
        libraryReadable: await hasReadableLibraryEdition(tx, organizationId),
      }
    );
  });
