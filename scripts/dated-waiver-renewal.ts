// A documentation waiver asserts that a dependency publishes no llms.txt. When
// healing finds that assertion still true on every sample, it renews the
// waiver on main in one proposal instead of leaving the date to whichever
// change next touches the owner file. Every other kind, and any probe that
// could not confirm absence, keeps its deadline.

import type { StringLiteral } from "../packages/scripts/src/syntax-tree";
import type { FixEvidence } from "./dated-waiver-fix-task";
import {
  type DocumentationSite,
  readDocumentationOwner,
} from "./dated-waiver-owners";
import { type DatedWaiver, DAY_MS, DOC_SOURCE_FILE } from "./dated-waivers";

// The owner policy allows at most 31 days between check and expiry.
export const RENEWAL_DAYS = 30;

export type RenewalDates = { checkedAt: string; expiresAt: string };

/** The check is recorded at the start of its UTC day, like hand renewals. */
export const renewalDates = (now: Date): RenewalDates => {
  const checked = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return {
    checkedAt: new Date(checked).toISOString(),
    expiresAt: new Date(checked + RENEWAL_DAYS * DAY_MS).toISOString(),
  };
};

export type RenewalPlan = {
  dates: RenewalDates;
  renewed: DatedWaiver[];
  // Absent entries that cannot be renewed alone: their dates are shared with
  // another entry, or their dates are not literals.
  held: DatedWaiver[];
  files: Record<string, string>;
  baseFiles: Record<string, string>;
};

// A date written once for several entries could only move for all of them.
const sharedDateLiterals = (
  sites: readonly DocumentationSite[],
): ReadonlySet<number> => {
  const seen = new Set<number>();
  const shared = new Set<number>();
  for (const { checkedAt, expiresAt } of sites) {
    for (const literal of [checkedAt, expiresAt]) {
      if (literal === undefined) {
        continue;
      }
      (seen.has(literal.start) ? shared : seen).add(literal.start);
    }
  }
  return shared;
};

type PlanRenewalOptions = {
  source: string;
  absent: readonly DatedWaiver[];
  now: Date;
};

export const planDocRenewal = ({
  source,
  absent,
  now,
}: PlanRenewalOptions): RenewalPlan => {
  const dates = renewalDates(now);
  const { sites } = readDocumentationOwner(source);
  const shared = sharedDateLiterals(sites);
  // Keyed by offset, so an entry reported twice is still edited once.
  const replacements = new Map<
    number,
    { literal: StringLiteral; value: string }
  >();
  const renewed: DatedWaiver[] = [];
  const held: DatedWaiver[] = [];
  for (const entry of absent) {
    const matches = sites.filter(({ dependency }) => dependency === entry.id);
    const site = matches.at(0);
    if (
      entry.kind !== "no-llms-txt" ||
      entry.source !== DOC_SOURCE_FILE ||
      matches.length !== 1 ||
      site?.checkedAt === undefined ||
      site.expiresAt === undefined ||
      site.expiresAt.value !== entry.expiresAt ||
      site.checkedAt.value !== entry.checkedAt ||
      shared.has(site.checkedAt.start) ||
      shared.has(site.expiresAt.start)
    ) {
      held.push(entry);
      continue;
    }
    replacements.set(site.checkedAt.start, {
      literal: site.checkedAt,
      value: dates.checkedAt,
    });
    replacements.set(site.expiresAt.start, {
      literal: site.expiresAt,
      value: dates.expiresAt,
    });
    renewed.push(entry);
  }
  let after = source;
  for (const { literal, value } of [...replacements.values()].toSorted(
    (left, right) => right.literal.start - left.literal.start,
  )) {
    after = `${after.slice(0, literal.start)}${JSON.stringify(value)}${after.slice(literal.end)}`;
  }
  readDocumentationOwner(after);
  return {
    dates,
    renewed,
    held,
    files: renewed.length > 0 ? { [DOC_SOURCE_FILE]: after } : {},
    baseFiles: renewed.length > 0 ? { [DOC_SOURCE_FILE]: source } : {},
  };
};

export type RenewalRecord = { entry: DatedWaiver; evidence: FixEvidence };

// Public proposal text: counts, probed URLs and provenance only. Captured
// probe output stays private like every other healing evidence.
export const renderRenewalEvidence = (
  records: readonly RenewalRecord[],
  dates: RenewalDates,
): string =>
  [
    "Renew documentation waivers whose canonical llms.txt is still absent.",
    "",
    `Checked: ${dates.checkedAt}. Expires: ${dates.expiresAt}.`,
    "",
    ...records.map(
      ({ entry, evidence }) =>
        `- ${entry.id}: ${evidence.command.at(3) ?? "no URL"} absent on ${evidence.attempts}/${entry.probe.attempts} samples.`,
    ),
    "",
    `Runner: ${records.at(0)?.evidence.runner ?? "unknown"}.`,
    `Commit: ${records.at(0)?.evidence.sha ?? "unknown"}.`,
    `Evidence: ${records.at(0)?.evidence.run ?? "unknown"}.`,
  ].join("\n");
