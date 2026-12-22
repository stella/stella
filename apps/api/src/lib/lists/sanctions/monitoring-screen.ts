import { panic } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { contacts } from "@/api/db/schema";
import {
  monitoringFingerprint,
  monitoringSubject,
} from "@/api/lib/lists/sanctions/monitoring-input";
import type { SanctionsIndexCache } from "@/api/lib/lists/sanctions/screening-index";
import {
  screenSanctionsSubjects,
  unavailableSanctionsScreening,
} from "@/api/lib/lists/sanctions/screening-service";
import type { SanctionsSourceSelection } from "@/api/lib/lists/sanctions/screening-service";

type PrepareMonitoringContactsOptions = {
  db: ScopedDb;
  contactRows: readonly (typeof contacts.$inferSelect)[];
  now: Date;
  sourceSelection: SanctionsSourceSelection;
  indexCache?: SanctionsIndexCache;
};

export const prepareMonitoringContacts = async ({
  db,
  contactRows,
  now,
  sourceSelection,
  indexCache,
}: PrepareMonitoringContactsOptions) => {
  const results = await screenSanctionsSubjects({
    db,
    sourceSelection,
    subjects: contactRows.map(monitoringSubject),
    practiceJurisdictions: [],
    now,
    resultMode: "complete",
    // Monitoring diffs each contact against the active edition, so it waits
    // for the process's build of it rather than screen an older index.
    indexEdition: "active",
    indexCache,
  });
  return contactRows.map((contact, index) => {
    const result =
      results.at(index) ?? panic("Monitoring batch outcome missing");
    // Invalid persisted names are an explicit unavailable result, never clear or a poisoned queue slot.
    const screened = result.isErr()
      ? unavailableSanctionsScreening({
          reason: "load-failed",
          practiceJurisdictions: [],
          now,
        })
      : result.value;
    return {
      contactId: contact.id,
      contactFingerprint: monitoringFingerprint(contact),
      lists: screened.lists.filter(
        ({ source }) =>
          sourceSelection.type === "all" ||
          sourceSelection.sources.includes(source),
      ),
    };
  });
};
