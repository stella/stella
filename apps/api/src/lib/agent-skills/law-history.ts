import { panic, Result, TaggedError } from "better-result";
import { and, asc, desc, inArray, or, sql } from "drizzle-orm";

import type { LegislationWindowDispositionBasis } from "@stll/api-contract/legislation-expression";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { wordingDayOf } from "@stll/api-contract/statute-version";
import { sha256Hex } from "@stll/sha256/bun";

import { allOf } from "@/api/db/predicates";
import type { agentSkillCitations } from "@/api/db/schema";
import { legislationDocuments } from "@/api/db/schema";
import {
  everyPrintedReading,
  readProvision,
} from "@/api/handlers/legislation/provision-text";
import {
  compareMarkedWordings,
  normalizeProvisionWording,
} from "@/api/handlers/legislation/provision-wording-change";
import {
  selectWorkKey,
  workKeyConditions,
} from "@/api/handlers/legislation/work-key";
import type { SafeId } from "@/api/lib/branded-types";
import { isCurrentVersionOfWork } from "@/api/lib/legal-search/legislation-current-version";
import { redistributableLegislationVersionFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  eligibleAtOpening,
  inForceToday,
  legalDayAt,
  legislationVersionRef,
  opensAfter,
  versionSortKey,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  type LegislationVersionAstRow,
  readVersionBlocksBatch,
  VERSION_CHANGE_COMPARISON_BATCH_MAX,
  versionAstColumns,
  type VersionStructure,
} from "@/api/lib/legal-search/legislation-version-blocks";
import {
  gapMarkerCount,
  servedText,
} from "@/api/lib/legal-search/statute-text-gaps";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";

const version = legislationVersionRef(legislationDocuments);

type ProvisionOptions = {
  documentId: SafeId<"legislationDocument">;
  anchor: string;
  legislationDb: LegislationReadDb;
};

class SkillProvisionUnavailableError extends TaggedError(
  "SkillProvisionUnavailableError",
)<{ message: string; documentId: SafeId<"legislationDocument"> }> {}

// The public history response clips long text for display. Compare the same
// exact anchor on the full blocks before projecting any evidence.
type Wording = { text: string; eli: string; versionValidFrom: string | null };
type Wordings = Map<SafeId<"legislationDocument">, Wording>;

/** The day a version is read for: today, or the nearest its window holds. */
const readingDay = (
  read: Parameters<typeof wordingDayOf>[0] & { country: string },
): string => wordingDayOf(read, legalToday(read.country));

const provisionWording = (
  structure: VersionStructure,
  scheme: ReturnType<typeof statuteAnchorSchemeFor>,
  provision: { anchorId: string; day: string },
) => {
  if (structure.type !== "blocks") {
    return structure;
  }
  const reading = everyPrintedReading(
    readProvision({ blocks: structure.blocks, scheme }, provision),
  );
  if (reading === null) {
    return { type: "absent" } as const;
  }
  if (reading.governingTruncated) {
    return { type: "unreadable" } as const;
  }
  // A wording is stored, compared and shown to a model, so it states the
  // places where words are missing itself.
  const text = [
    ...reading.governing
      .filter((part) => part.position === "lead-in")
      .map((part) => servedText(part.body)),
    servedText(reading.body),
    ...reading.governing
      .filter((part) => part.position === "closing")
      .map((part) => servedText(part.body)),
  ].join("\n");
  return { type: "found", text } as const;
};

export type ProvisionReading = ReturnType<typeof provisionWording>;

/** Decode each selected document once, even when many sections of the same
 * statute are cited. Keep only the requested wordings after the read. */
export const readSkillProvisionBatch = async (
  documents: Map<
    SafeId<"legislationDocument">,
    LegislationVersionAstRow & {
      country: string;
      versionValidFrom: string | null;
      versionValidTo: string | null;
      windowDispositionBasis: LegislationWindowDispositionBasis | null;
      anchors: Set<string>;
    }
  >,
  legislationDb: LegislationReadDb,
) => {
  const versions = await readVersionBlocksBatch({
    rows: [...documents.values()],
    legislationDb,
    surface: "search",
    step: "skillCitations.corpusAst",
    select: (structure, { id }) => {
      const document = documents.get(id) ?? panic("Unknown cited document");
      const scheme = statuteAnchorSchemeFor(document.country);
      const readings = new Map<string, ProvisionReading>();
      for (const anchor of document.anchors) {
        readings.set(
          anchor,
          provisionWording(structure, scheme, {
            anchorId: anchor,
            day: readingDay(document),
          }),
        );
      }
      return readings;
    },
  });
  return new Map(versions.map(({ id, value }) => [id, value]));
};

const readableVersions = async (
  ids: SafeId<"legislationDocument">[],
  legislationDb: LegislationReadDb,
) =>
  await legislationDb(
    async (tx) =>
      await tx
        .select({
          ...versionAstColumns(),
          country: legislationDocuments.country,
          eli: legislationDocuments.eli,
          versionValidFrom: legislationDocuments.versionValidFrom,
          versionValidTo: legislationDocuments.versionValidTo,
          windowDispositionBasis: legislationDocuments.windowDispositionBasis,
        })
        .from(legislationDocuments)
        .where(
          and(
            inArray(legislationDocuments.id, ids),
            redistributableLegislationVersionFor("search"),
          ),
        )
        .limit(ids.length),
  );

/** Review only the cited expression, under the same distribution rules as search. */
export const readReviewWordings = async (
  pins: readonly {
    documentId: SafeId<"legislationDocument">;
    anchor: string;
  }[],
  legislationDb: LegislationReadDb,
) => {
  const anchors = new Map<SafeId<"legislationDocument">, Set<string>>();
  for (const { documentId, anchor } of pins) {
    const requested = anchors.get(documentId) ?? new Set<string>();
    requested.add(anchor);
    anchors.set(documentId, requested);
  }
  const versions = await readableVersions([...anchors.keys()], legislationDb);
  return await readSkillProvisionBatch(
    new Map(
      versions.map((row) => [
        row.id,
        { ...row, anchors: anchors.get(row.id) ?? new Set<string>() },
      ]),
    ),
    legislationDb,
  );
};

const readWordings = async (
  ids: SafeId<"legislationDocument">[],
  anchor: string,
  legislationDb: LegislationReadDb,
): Promise<Result<Wordings, SkillProvisionUnavailableError>> => {
  const wordings: Wordings = new Map();
  if (ids.length === 0) {
    return Result.ok(wordings);
  }
  const rows = await readableVersions(ids, legislationDb);
  const first = rows.at(0);
  if (first === undefined) {
    return Result.ok(wordings);
  }
  // All ids are from one work, including any predecessor on the page boundary.
  const scheme = statuteAnchorSchemeFor(first.country);
  const versions = await readVersionBlocksBatch({
    rows,
    legislationDb,
    surface: "search",
    step: "skillCitations.corpusAst",
    select: (structure, { id }) => {
      const row =
        rows.find((item) => item.id === id) ??
        panic("Unknown provision version");
      return provisionWording(structure, scheme, {
        anchorId: anchor,
        day: readingDay(row),
      });
    },
  });
  for (const { id, value } of versions) {
    if (value.type === "unreadable") {
      return Result.err(
        new SkillProvisionUnavailableError({
          documentId: id,
          message: "Could not read the cited legislation document",
        }),
      );
    }
    if (value.type === "found") {
      const row =
        rows.find((item) => item.id === id) ??
        panic("Unknown provision version");
      wordings.set(id, {
        text: value.text,
        eli: row.eli,
        versionValidFrom: row.versionValidFrom,
      });
    }
  }
  return Result.ok(wordings);
};

/** At extraction an unavailable reference counts as unresolved. A watcher retries it. */
export const readSkillProvision = async ({
  documentId,
  anchor,
  legislationDb,
}: ProvisionOptions) => {
  const result = await readWordings([documentId], anchor, legislationDb);
  return result.isOk() ? (result.value.get(documentId) ?? null) : null;
};

type Citation = Pick<
  typeof agentSkillCitations.$inferSelect,
  | "documentId"
  | "anchor"
  | "kind"
  | "appliedVersion"
  | "snapshotText"
  | "snapshotHash"
>;

export const sameProvisionWording = (left: string, right: string): boolean =>
  normalizeProvisionWording(left) === normalizeProvisionWording(right);

/** Whether the law says something else; missing words are no change. */
const wordingChanged = (older: string, newer: string): boolean =>
  compareMarkedWordings({
    same: sameProvisionWording(older, newer),
    gaps: { older: gapMarkerCount(older), newer: gapMarkerCount(newer) },
  }) === "changed";

type SkillLawChange = {
  previously: string;
  now: string;
  inForce: string | null;
  transitional: string | null;
  versionKey: string;
  /** When the changed version was stored; null for a text updated in place. */
  recordedAt: Date | null;
};

type VersionCursor = {
  id: SafeId<"legislationDocument">;
  opening: string;
};

const PAGE_SIZE = VERSION_CHANGE_COMPARISON_BATCH_MAX;

export const readSkillLawChanges = async (
  citation: Citation,
  legislationDb: LegislationReadDb,
  after: VersionCursor | null | "latest" = null,
): Promise<
  Result<
    { items: SkillLawChange[]; next: VersionCursor | null },
    SkillProvisionUnavailableError
  >
> => {
  const { documentId, anchor, appliedVersion } = citation;
  const work = await legislationDb(
    async (tx) => await selectWorkKey(tx, documentId, "search"),
  );
  if (work === null) {
    return Result.ok({ items: [], next: null });
  }
  // An undated source can later start publishing consolidations. Follow
  // its currently applicable expression, never a withdrawn or future one.
  let readingId = documentId;
  if (citation.kind === "undated") {
    const [current] = await legislationDb(
      async (tx) =>
        await tx
          .select({ id: legislationDocuments.id })
          .from(legislationDocuments)
          .where(
            allOf([
              ...workKeyConditions(work, "search"),
              inForceToday(version),
              isCurrentVersionOfWork,
            ]),
          )
          .limit(1),
    );
    if (current === undefined) {
      return Result.ok({ items: [], next: null });
    }
    readingId = current.id;
  }
  const pinned = await readWordings([readingId], anchor, legislationDb);
  if (pinned.isErr()) {
    return Result.err(pinned.error);
  }
  const basis = pinned.value.get(readingId);
  if (basis === undefined) {
    return Result.ok({ items: [], next: null });
  }
  const { text } = basis;
  switch (citation.kind) {
    case "undated": {
      const previously =
        citation.snapshotText ?? panic("Missing undated citation snapshot");
      const hash = sha256Hex(text);
      if (hash === citation.snapshotHash || !wordingChanged(previously, text)) {
        return Result.ok({ items: [], next: null });
      }
      return Result.ok({
        items: [
          {
            previously,
            now: text,
            inForce: null,
            transitional: null,
            versionKey: hash,
            recordedAt: null,
          },
        ],
        next: null,
      });
    }
    case "dated":
      break;
    default:
      return panic(
        "Unknown skill citation kind",
        citation.kind satisfies never,
      );
  }
  if (appliedVersion === null) {
    return panic("Missing dated citation version");
  }

  // The watch compares the skill directly with the newest eligible text.
  // Never publish an intermediate wording while a later page is waiting.
  const latest = after === "latest";
  const cursor = latest ? null : after;
  const order = latest ? desc : asc;
  const candidates = await legislationDb(
    async (tx) =>
      await tx
        .select({
          id: legislationDocuments.id,
          opening: legislationDocuments.versionValidFrom,
          recordedAt: legislationDocuments.createdAt,
        })
        .from(legislationDocuments)
        .where(
          allOf([
            ...workKeyConditions(work, "search"),
            eligibleAtOpening(version),
            opensAfter(version, sql`${appliedVersion}::date`),
            or(
              and(inForceToday(version), isCurrentVersionOfWork),
              opensAfter(version, legalDayAt(version.country)),
            ),
            cursor === null
              ? undefined
              : sql`(${versionSortKey(legislationDocuments.versionValidFrom)}, ${legislationDocuments.id}) > (${cursor.opening}::date, ${cursor.id}::uuid)`,
          ]),
        )
        .orderBy(
          order(legislationDocuments.versionValidFrom),
          order(legislationDocuments.id),
        )
        .limit(latest ? 1 : PAGE_SIZE + 1),
  );

  const page = candidates.slice(0, PAGE_SIZE);
  const ids = page.map(({ id }) => id);
  if (cursor !== null) {
    ids.push(cursor.id);
  }
  const wordings = await readWordings(ids, anchor, legislationDb);
  const changes: SkillLawChange[] = [];
  let last: VersionCursor | null = null;
  if (wordings.isErr()) {
    return Result.err(wordings.error);
  }
  // Historical amendments may have closed before this observation. Start
  // with the applied wording, then suppress reprints across page boundaries.
  let previous =
    cursor === null ? text : (wordings.value.get(cursor.id)?.text ?? text);
  for (const { id, opening, recordedAt } of page) {
    last = {
      id,
      opening: opening ?? panic("A later version must have a date"),
    };
    const next = wordings.value.get(id);
    if (next === undefined) {
      continue;
    }
    if (
      wordingChanged(text, next.text) &&
      wordingChanged(previous, next.text)
    ) {
      const wording = normalizeProvisionWording(next.text);
      changes.push({
        previously: text,
        now: next.text,
        inForce: last.opening,
        transitional: null,
        // A publisher may correct a consolidation in place. Changes to
        // unrelated paragraphs must not produce another notification.
        versionKey: sha256Hex(JSON.stringify([id, last.opening, wording])),
        recordedAt,
      });
    }
    previous = next.text;
  }
  return Result.ok({
    items: changes,
    next: candidates.length > PAGE_SIZE ? last : null,
  });
};
