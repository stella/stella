import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import {
  softLawDocumentLocators,
  softLawDocuments,
  softLawDocumentVersions,
  softLawSources,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import type { MaintenanceDb } from "@/api/lib/db/maintenance-db";
import type {
  SoftLawAuthority,
  SoftLawMetadata,
} from "@/api/lib/legal-search/soft-law-types";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Stores two invented guidance documents, for a journey that reads them: one
// of an issuer whose text is shown, one of an issuer whose text stays with the
// publisher. Prints their ids. The issuers are named only by the serving rules
// they fall under; every title and sentence is invented. Guidance belongs to no
// organization, so the journey removes its own documents again.
//
// Usage: bun scripts/seed-guidance.ts <title> <sentence of the text>
//        bun scripts/seed-guidance.ts --remove <source id>
requireLocalDevOpen("Seeding guidance");

const REMOVE = "--remove";
const adapterKeyOf = (sourceId: SafeId<"softLawSource">) =>
  `journey-guidance-${sourceId}`;
const ISSUED_ON = "2025-03-01";

type SeededGuidance = {
  authority: SoftLawAuthority;
  jurisdiction: string;
  kind: SoftLawMetadata["kind"];
};

const SHOWN: SeededGuidance = {
  authority: "eu-edpb",
  jurisdiction: "EU",
  kind: "guideline",
};
const AT_PUBLISHER: SeededGuidance = {
  authority: "cz-mv-psmv",
  jurisdiction: "CZ",
  kind: "opinion",
};

const removeGuidance = async (
  db: MaintenanceDb,
  sourceId: SafeId<"softLawSource">,
) =>
  await withAggregateTransaction(db, async (tx) => {
    const seeded = tx
      .select({ id: softLawDocuments.id })
      .from(softLawDocuments)
      .where(eq(softLawDocuments.sourceId, sourceId));
    await tx
      .delete(softLawDocumentLocators)
      .where(eq(softLawDocumentLocators.sourceId, sourceId));
    await tx
      .delete(softLawDocumentVersions)
      .where(inArray(softLawDocumentVersions.documentId, seeded));
    await tx
      .delete(softLawDocuments)
      .where(eq(softLawDocuments.sourceId, sourceId));
    // Only a source this script stored, whatever id it is given.
    const removed = await tx
      .delete(softLawSources)
      .where(
        and(
          eq(softLawSources.id, sourceId),
          eq(softLawSources.adapterKey, adapterKeyOf(sourceId)),
        ),
      )
      .returning({ id: softLawSources.id });
    if (removed.length !== 1) {
      panic("No guidance of this script has that source");
    }
  });

await runScriptWithErrorOutput(async () => {
  const [title = "Synthetic guidance", sentence = "Synthetic text."] =
    process.argv.slice(2);
  const db = openMaintenanceDb({ readOnly: false });
  if (title === REMOVE) {
    await removeGuidance(db, toSafeId<"softLawSource">(sentence));
    return;
  }
  const seeded = await withAggregateTransaction(db, async (tx) => {
    const sourceId = createSafeId<"softLawSource">();
    const run = createSafeId<"systemScriptRun">();
    const now = new Date();
    await tx.insert(softLawSources).values({
      id: sourceId,
      adapterKey: adapterKeyOf(sourceId),
      descriptor: {
        license: "public-domain",
        attribution: null,
        allowsRedistribution: false,
        allowsDerivedAi: false,
      },
    });
    const store = async ({ authority, jurisdiction, kind }: SeededGuidance) => {
      const id = createSafeId<"softLawDocument">();
      const metadata: SoftLawMetadata = {
        title,
        kind,
        statedReference: { state: "not_stated" },
        issuedOn: { state: "stated", value: ISSUED_ON },
        expression: {
          type: "identified",
          language: "en",
          revision: { state: "not_stated" },
        },
        validity: { state: "not_stated", basis: "source_stated" },
      };
      await tx.insert(softLawDocuments).values({
        id,
        sourceId,
        identityKey: authority,
        jurisdiction,
        authority,
        kind,
        title,
        statedReferenceState: "not_stated",
        issuedOn: ISSUED_ON,
        issuedOnState: "stated",
        listingState: "listed",
        validityState: "not_stated",
        validityBasis: "source_stated",
        firstSeenAt: now,
        lastSeenAt: now,
        lastSeenRun: run,
      });
      await tx.insert(softLawDocumentVersions).values({
        id: createSafeId<"softLawDocumentVersion">(),
        documentId: id,
        sequence: 1,
        contentHash: `journey-${id}`,
        rawObjects: [],
        metadata,
        extractedText: `${title}\n\n${sentence}`,
        extractionQuality: "html",
        sourceDates: {},
        observedFrom: now,
      });
      await tx.insert(softLawDocumentLocators).values({
        id: createSafeId<"softLawDocumentLocator">(),
        sourceId,
        documentId: id,
        url: `https://publisher.example/${id}`,
        firstSeenAt: now,
        lastSeenAt: now,
        lastSeenRun: run,
        state: "current",
      });
      return id;
    };
    return {
      atPublisher: await store(AT_PUBLISHER),
      shown: await store(SHOWN),
      sourceId,
    };
  });
  process.stdout.write(`${JSON.stringify(seeded)}\n`);
});
// Open connections would keep the process alive.
process.exit();
