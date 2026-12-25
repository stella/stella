import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { SANCTIONS_SOURCES } from "@stll/sanctions";
import type { SanctionsEntry } from "@stll/sanctions";
import { sha256Hex } from "@stll/sha256/node";

import {
  contacts,
  sanctionsContactMarks,
  sanctionsContactMatches,
  sanctionsEditionEntries,
  sanctionsEditions,
  sanctionsEntryPayloads,
  sanctionsSources,
} from "@/api/db/schema";
import {
  createOrganizationBackgroundDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import readSanctions from "@/api/handlers/contacts/sanctions/get";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { drainSanctionsContactMarks } from "@/api/lib/lists/sanctions/monitoring-drain";
import { sanctionsSourceIds } from "@/api/lib/lists/sanctions/source-config";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { type rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

const LISTED = "Synthetic Listed Person";
const ENTRY_ID = "listed-person";
const SOURCE = "eu";

export const CONTACT_MISSING = {
  code: 404,
  response: { message: "Contact not found" },
} as const;

/**
 * Two contacts of the first organization and one of the second, each screened
 * by the monitoring job against a list that names them.
 */
export const screenedContacts = async ({ request, ids, testDb }: Actors) => {
  const now = new Date();
  const editionId = createSafeId<"sanctionsEdition">();
  const contentHash = sha256Hex(ENTRY_ID);
  const payload = {
    source: SOURCE,
    issuer: SANCTIONS_SOURCES[SOURCE].issuer,
    sourceId: ENTRY_ID,
    referenceNumber: null,
    entityType: "person",
    names: [{ name: LISTED, quality: "strong" }],
    birthDates: [],
    nationalities: [],
    identifiers: [],
    addresses: [],
    programme: null,
    legalBasis: null,
    listedOn: null,
    sourceUrl: "https://example.test/listed-person",
  } satisfies SanctionsEntry;
  await testDb
    .insert(sanctionsSources)
    .values(
      sanctionsSourceIds().map((id) => ({
        id,
        issuer: SANCTIONS_SOURCES[id].issuer,
        markerUrl: "https://example.test/sanctions",
      })),
    )
    .onConflictDoNothing();
  await testDb.insert(sanctionsEditions).values({
    id: editionId,
    sourceId: SOURCE,
    markerKey: contentHash,
    contentHash,
    publishedAt: "2026-10-02",
    state: "ready",
    entryCount: 1,
  });
  await testDb.insert(sanctionsEntryPayloads).values({ contentHash, payload });
  await testDb
    .insert(sanctionsEditionEntries)
    .values({ editionId, sourceEntryId: ENTRY_ID, contentHash });
  await testDb
    .update(sanctionsSources)
    .set({ activeEditionId: editionId, lastSuccessfulVerifiedAt: now })
    .where(eq(sanctionsSources.id, SOURCE));
  await testDb
    .update(contacts)
    .set({ displayName: LISTED })
    .where(inArray(contacts.id, [ids.contactA, ids.contactA2, ids.contactB]));
  // Saving a contact queues it for the next screening; that one starts now.
  await testDb.update(sanctionsContactMarks).set({ scheduledAt: now });
  for (const organizationId of [ids.orgA, ids.orgB]) {
    const drained = await drainSanctionsContactMarks({
      db: createOrganizationBackgroundDb(
        markRlsDatabase(executeRowsDatabase(testDb)),
        organizationId,
      ),
      organizationId,
      now,
      signal: new AbortController().signal,
    });
    if (drained.isErr()) {
      panic("The contacts were not screened", drained.error);
    }
  }

  /** What a colleague sees on the contact. */
  const seen = async (
    contactId: SafeId<"contact">,
    by: "lawyer" | "stranger" = "lawyer",
  ) => {
    const { contactMode, firmMode, matches } = await shownBy(
      readSanctions,
      v.object({
        contactMode: v.string(),
        firmMode: v.string(),
        matches: v.object({
          items: v.array(
            v.object({
              sourceEntryId: v.string(),
              disposition: v.string(),
              reviewedBy: v.nullable(v.string()),
              reviewReason: v.nullable(v.string()),
            }),
          ),
        }),
      }),
      request(readSanctions, {
        by,
        method: "GET",
        route: "/v1/contacts/:contactId/sanctions",
        params: { contactId },
        query: {},
      }),
    );
    return { contactMode, firmMode, matches: matches.items };
  };
  const storedMatch = async (contactId: SafeId<"contact">) => {
    const [match] = await testDb
      .select()
      .from(sanctionsContactMatches)
      .where(
        and(
          eq(sanctionsContactMatches.organizationId, ids.orgA),
          eq(sanctionsContactMatches.contactId, contactId),
        ),
      );
    return match ?? panic("The contact has no match");
  };
  const open = {
    sourceEntryId: ENTRY_ID,
    disposition: "needs-review",
    reviewedBy: null,
    reviewReason: null,
  };
  /** A monitored contact whose match nobody reviewed yet. */
  const matched = {
    contactMode: "included",
    firmMode: "enabled",
    matches: [open],
  };
  return { matched, open, seen, storedMatch };
};
