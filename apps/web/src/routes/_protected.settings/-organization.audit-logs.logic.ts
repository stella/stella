import {
  AUDIT_PERFORMER_FILTER,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import type {
  AuditPerformerFilter,
  AuditResourceType,
} from "@stll/api-contract/audit-log";

// Background services write far more rows than people do; the log opens on
// what members did and shows automations on request.
export const DEFAULT_PERFORMER_FILTER = AUDIT_PERFORMER_FILTER.people;
export const AUDIT_LOG_PAGE_LIMIT = 20;
export const ALL_PERFORMERS = "all";

export type PerformerChoice = AuditPerformerFilter | typeof ALL_PERFORMERS;

export const toPerformerChoice = (value: string | null): PerformerChoice => {
  if (value === AUDIT_PERFORMER_FILTER.automations) {
    return AUDIT_PERFORMER_FILTER.automations;
  }
  if (value === ALL_PERFORMERS) {
    return ALL_PERFORMERS;
  }
  return DEFAULT_PERFORMER_FILTER;
};

const MATTER_RESOURCE_TYPE_ALIAS = "matter";
const AUDIT_RESOURCE_TYPES = Object.values(AUDIT_RESOURCE_TYPE);

/**
 * The typed resource type filter: none, one known resource type, or text that
 * names no resource type (which no audit entry can match).
 */
export type AuditResourceTypeFilter =
  | { type: "any" }
  | { type: "kind"; kind: AuditResourceType }
  | { type: "unmatched" };

/**
 * Translates user-facing resource type names (such as "matter" or a localized
 * resource label) to the internal audit resource type at the filter boundary.
 */
export const resolveAuditResourceTypeFilter = (
  raw: string,
  resolveLabel?: (resourceType: AuditResourceType) => string,
): AuditResourceTypeFilter => {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { type: "any" };
  }
  const normalized = trimmed.toLocaleLowerCase();
  const exact = AUDIT_RESOURCE_TYPES.find((kind) => kind === normalized);
  if (exact !== undefined) {
    return { type: "kind", kind: exact };
  }
  if (normalized === MATTER_RESOURCE_TYPE_ALIAS) {
    return { type: "kind", kind: AUDIT_RESOURCE_TYPE.WORKSPACE };
  }
  if (resolveLabel) {
    for (const resourceType of AUDIT_RESOURCE_TYPES) {
      if (
        resolveLabel(resourceType).trim().toLocaleLowerCase() === normalized
      ) {
        return { type: "kind", kind: resourceType };
      }
    }
  }
  return { type: "unmatched" };
};

type AuditLogDay<Entry> = { day: string; entries: readonly Entry[] };

/** The entries under the days they fell on, in the order the log lists them. */
export const groupAuditLogDays = <Entry>(
  entries: readonly Entry[],
  dayOf: (entry: Entry) => string,
): readonly AuditLogDay<Entry>[] =>
  [...Map.groupBy(entries, dayOf)].map(([day, dayEntries]) => ({
    day,
    entries: dayEntries,
  }));
