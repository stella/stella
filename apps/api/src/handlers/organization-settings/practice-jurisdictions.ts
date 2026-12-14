import { Result, TaggedError } from "better-result";
import { eq } from "drizzle-orm";

import { isCountryCode } from "@stll/country-codes";

import { libraryUsageItems, organizationSettings } from "@/api/db/schema";
import type { PracticeJurisdiction } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { detached } from "@/api/lib/analytics/capture";
import { getServerAnalytics } from "@/api/lib/analytics/client";
import { arrayOrEmpty } from "@/api/lib/array";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIBRARY_USAGE_DUE_NOW } from "@/api/lib/templates/library-usage/recount";
import { publishMcpToolProjectionChange } from "@/api/mcp/tool-freshness";

export type RawJurisdictionInput = {
  countryCode: string;
  isPrimary: boolean;
};

// Drops entries whose countryCode is not in @stll/country-codes, deduplicates
// by canonical (uppercased) code, and ensures at most one entry is primary.
// If none was flagged, promote the first normalized item.
const normalizePracticeJurisdictions = (
  jurisdictions: readonly RawJurisdictionInput[],
): PracticeJurisdiction[] => {
  const normalized: PracticeJurisdiction[] = [];
  const seen = new Set<string>();
  let primaryAssigned = false;

  for (const jurisdiction of jurisdictions) {
    const countryCode = jurisdiction.countryCode.toUpperCase();

    if (!isCountryCode(countryCode) || seen.has(countryCode)) {
      continue;
    }

    seen.add(countryCode);
    const isPrimary: boolean = jurisdiction.isPrimary && !primaryAssigned;
    primaryAssigned = primaryAssigned || isPrimary;
    normalized.push({ countryCode, isPrimary });
  }

  if (normalized.length === 0 || primaryAssigned) {
    return normalized;
  }

  const first = normalized.at(0);

  if (!first) {
    return normalized;
  }

  return [{ ...first, isPrimary: true }, ...normalized.slice(1)];
};

// Mirrors the persisted setting onto the PostHog organization group profile
// so insights can break down usage by an organization's selected
// jurisdictions. Called after the transaction commits, never inside it: a
// rollback must not leave a phantom group profile.
const identifyOrganizationJurisdictions = (
  organizationId: SafeId<"organization">,
  practiceJurisdictions: readonly PracticeJurisdiction[],
): void => {
  getServerAnalytics().identifyOrganizationGroup({
    organizationId,
    properties: {
      practice_jurisdictions: practiceJurisdictions.map(
        (jurisdiction) => jurisdiction.countryCode,
      ),
      primary_jurisdiction:
        practiceJurisdictions.find((jurisdiction) => jurisdiction.isPrimary)
          ?.countryCode ?? null,
    },
  });
};

type UpsertPracticeJurisdictionsOptions = {
  organizationId: SafeId<"organization">;
  practiceJurisdictions: PracticeJurisdiction[];
  recordAuditEvent: AuditRecorder;
  tx: Transaction;
};

const upsertPracticeJurisdictions = async ({
  organizationId,
  practiceJurisdictions,
  recordAuditEvent,
  tx,
}: UpsertPracticeJurisdictionsOptions) => {
  const previous = await tx.query.organizationSettings.findFirst({
    where: { organizationId: { eq: organizationId } },
    columns: { practiceJurisdictions: true },
  });

  await tx
    .insert(organizationSettings)
    .values({
      id: createSafeId<"organizationSettings">(),
      organizationId,
      practiceJurisdictions,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: {
        practiceJurisdictions,
        updatedAt: new Date(),
      },
    });
  // The primary jurisdiction decides the zone of an organization without
  // one of its own, and with it the window of every usage count.
  await tx
    .update(libraryUsageItems)
    .set({ refreshDueAt: LIBRARY_USAGE_DUE_NOW })
    .where(eq(libraryUsageItems.organizationId, organizationId));

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    changes: {
      practiceJurisdictions: {
        old: arrayOrEmpty(previous?.practiceJurisdictions),
        new: practiceJurisdictions,
      },
    },
  });
};

/** More than one requested jurisdiction was marked primary. */
export class MultiplePrimaryJurisdictionsError extends TaggedError(
  "MultiplePrimaryJurisdictionsError",
)<{ message: string }> {}

type SavePracticeJurisdictionsOptions = {
  organizationId: SafeId<"organization">;
  requested: readonly RawJurisdictionInput[];
  recordAuditEvent: AuditRecorder;
  tx: Transaction;
};

/**
 * The one way an organization's practice jurisdictions change, for the
 * settings page, onboarding and the MCP tool alike: refuse a second primary,
 * keep known countries once each with exactly one primary, store and audit
 * them, then, once committed, update the analytics profile and the MCP tool
 * projection that depends on them.
 */
export const savePracticeJurisdictions = async ({
  organizationId,
  requested,
  recordAuditEvent,
  tx,
}: SavePracticeJurisdictionsOptions): Promise<
  Result<PracticeJurisdiction[], MultiplePrimaryJurisdictionsError>
> => {
  if (requested.filter((jurisdiction) => jurisdiction.isPrimary).length > 1) {
    return Result.err(
      new MultiplePrimaryJurisdictionsError({
        message: "Only one jurisdiction can be primary",
      }),
    );
  }
  const practiceJurisdictions = normalizePracticeJurisdictions(requested);
  await upsertPracticeJurisdictions({
    organizationId,
    practiceJurisdictions,
    recordAuditEvent,
    tx,
  });
  // Never inside the transaction: a rollback must not leave a phantom
  // analytics profile or a projection that announces a change.
  afterCommit(() => {
    identifyOrganizationJurisdictions(organizationId, practiceJurisdictions);
    detached(
      async () => await publishMcpToolProjectionChange({ organizationId }),
      "mcp.practice-jurisdiction-tool-projection",
    );
  });
  return Result.ok(practiceJurisdictions);
};
