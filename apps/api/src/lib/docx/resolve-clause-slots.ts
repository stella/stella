/**
 * Resolve clause slot markers to RichPatchValue content
 * by looking up linked clauses via the templateClauses
 * table and fetching their body from the appropriate
 * clauseVersion.
 */

import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type { ClauseSlot } from "@stll/docx-engine/clause-slots";
import type { ClauseProvenance } from "@stll/docx-engine/types";

import { anyOf } from "@/api/db/predicates";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { clauseVersions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { clauseBodyToPlainText } from "@/api/lib/clauses/clause-to-patch";
import type { ClauseBody } from "@/api/lib/clauses/types";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { LIMITS } from "@/api/lib/limits";
import { isVariantDeleted } from "@/api/lib/template-clause-links";

// ── Version parsing ──────────────────────────────────

const VERSION_NUM_RE = /^v(?<num>\d+)$/u;

// ── Public API ───────────────────────────────────────

/**
 * Resolve raw linked bodies keyed by patch key. The fill service resolves
 * directives after values are final; the fill UI can show and adjust the body.
 */
export const resolveClauseSlotBodies = async (
  templateId: SafeId<"template">,
  slots: ClauseSlot[],
  scopedDb: ScopedDb,
  organizationId: SafeId<"organization">,
): Promise<Record<string, ClauseBody>> => {
  const resolved = await resolveClauseSlotSources(
    templateId,
    slots,
    scopedDb,
    organizationId,
  );

  const bodies = new Map<string, ClauseBody>();

  for (const slot of slots) {
    const body = resolved.get(slot.patchKey)?.body;
    if (body) {
      bodies.set(slot.patchKey, body);
    }
  }

  return Object.fromEntries(bodies);
};

/**
 * Resolve each clause slot to its linked clause's PLAIN TEXT, keyed by
 * slot NAME (not the patch key) so the live fill preview can match the
 * folio clause-slot directive (`scanDirectives` exposes the slot name as
 * a clause range's `expr`). Uses the same version/variant resolution as
 * {@link resolveClauseSlotBodies} so the preview matches what fill produces.
 *
 * The preview is a single inline indicator of what the slot fills with:
 * the clause text is flattened to one line and truncated. The actual fill
 * inserts the full rich clause via {@link resolveClauseSlotBodies}; faithful
 * multi-paragraph layout in the live preview is a future item.
 */
export const resolveClauseSlotTexts = async (
  templateId: SafeId<"template">,
  slots: ClauseSlot[],
  scopedDb: ScopedDb,
  organizationId: SafeId<"organization">,
): Promise<Record<string, string>> => {
  const bodies = await resolveClauseSlotSources(
    templateId,
    slots,
    scopedDb,
    organizationId,
  );

  const texts = new Map<string, string>();

  for (const slot of slots) {
    const body = bodies.get(slot.patchKey)?.body;
    if (body) {
      // Flatten paragraph breaks so the clause flows as one inline run in the
      // preview (wraps within the column); the actual fill inserts the full
      // multi-paragraph rich clause. Not truncated — the author sees it all.
      texts.set(
        slot.name,
        clauseBodyToPlainText(body).replace(/\s+/gu, " ").trim(),
      );
    }
  }

  return Object.fromEntries(texts);
};

// ── Batched resolution ───────────────────────────────

/** The body a slot's link points at, before any row is read. */
type SlotTarget =
  | { type: "variant"; variantId: SafeId<"clauseVariant"> }
  | { type: "pinnedVersion"; versionId: SafeId<"clauseVersion"> }
  | { type: "clauseVersion"; clauseId: SafeId<"clause">; version: number }
  | { type: "currentVersion"; clauseId: SafeId<"clause"> };

type SlotLink = {
  clauseId: SafeId<"clause"> | null;
  clauseVariantId: SafeId<"clauseVariant"> | null;
  clauseVariantLabel: string | null;
  clauseVersionId: SafeId<"clauseVersion"> | null;
};

/**
 * Which body a slot resolves to, from the link row alone. Returns undefined
 * when the slot is unlinked or its variant is deleted (without an explicit
 * modifier).
 */
const planSlotTarget = (
  slot: ClauseSlot,
  link: SlotLink,
): SlotTarget | undefined => {
  const clauseId = link.clauseId;
  if (!clauseId) {
    return undefined;
  }

  // A deleted variant must not silently fall back to the clause
  // head. Leaving the marker unfilled reports it as an unmatched
  // placeholder (named after the slot) in fill diagnostics. An
  // explicit :latest / :vN modifier never used the variant, so it
  // still resolves.
  if (slot.versionModifier === undefined && isVariantDeleted(link)) {
    return undefined;
  }

  // :latest — always use the clause's current version
  if (slot.versionModifier === "latest") {
    return { type: "currentVersion", clauseId };
  }

  // :vN — use a specific version number
  const vMatch = slot.versionModifier?.match(VERSION_NUM_RE);
  if (vMatch) {
    return {
      type: "clauseVersion",
      clauseId,
      version: Number.parseInt(vMatch.groups?.["num"] ?? "0", 10),
    };
  }

  // A linked variant is an author-chosen alternative body (not a
  // version). It wins over the pinned/current version, but an explicit
  // slot modifier (:latest / :vN, handled above) still takes precedence
  // — that marker targets the clause's main versions, not the variant.
  if (link.clauseVariantId) {
    return { type: "variant", variantId: link.clauseVariantId };
  }

  // No modifier — use the pinned version from the link
  if (link.clauseVersionId) {
    return { type: "pinnedVersion", versionId: link.clauseVersionId };
  }

  return { type: "currentVersion", clauseId };
};

/** `clause_versions` is unique on (clauseId, version); key its bodies the same. */
const clauseVersionKey = (
  clauseId: SafeId<"clause">,
  version: number,
): string => `${clauseId}:${version}`;

type TargetBodies = {
  currentVersionByClauseId: ReadonlyMap<SafeId<"clause">, number>;
  bodyByClauseVersion: ReadonlyMap<string, ClauseBody>;
  bodyByVersionId: ReadonlyMap<SafeId<"clauseVersion">, ClauseBody>;
  bodyByVariantId: ReadonlyMap<SafeId<"clauseVariant">, ClauseBody>;
};

const targetBody = (
  target: SlotTarget,
  bodies: TargetBodies,
): ClauseBody | undefined => {
  switch (target.type) {
    case "variant":
      return bodies.bodyByVariantId.get(target.variantId);
    case "pinnedVersion":
      return bodies.bodyByVersionId.get(target.versionId);
    case "clauseVersion":
      return bodies.bodyByClauseVersion.get(
        clauseVersionKey(target.clauseId, target.version),
      );
    case "currentVersion": {
      const version = bodies.currentVersionByClauseId.get(target.clauseId);
      return version === undefined
        ? undefined
        : bodies.bodyByClauseVersion.get(
            clauseVersionKey(target.clauseId, version),
          );
    }
    default:
      target satisfies never;
      return panic(`Unhandled clause slot target: ${String(target)}`);
  }
};

type SlotLinksOptions = {
  tx: Transaction;
  templateId: SafeId<"template">;
  organizationId: SafeId<"organization">;
  slotNames: string[];
};

/** Every link of the slots: a template holds at most this many. */
const readSlotLinks = async ({
  tx,
  templateId,
  organizationId,
  slotNames,
}: SlotLinksOptions) =>
  await boundedAll({
    invariant:
      "LIMITS.templateClausesPerTemplate (lib/template-clause-links.ts)",
    max: LIMITS.templateClausesPerTemplate,
    table: "template_clauses",
    query: (limit) =>
      tx.query.templateClauses.findMany({
        where: {
          templateId: { eq: templateId },
          organizationId: { eq: organizationId },
          slotName: { in: slotNames },
        },
        columns: {
          slotName: true,
          clauseId: true,
          clauseVariantId: true,
          clauseVariantLabel: true,
          clauseVersionId: true,
        },
        with: {
          clause: {
            columns: { id: true, title: true },
            where: { organizationId: { eq: organizationId } },
          },
        },
        limit,
      }),
  });

/**
 * Resolve every slot's clause body in a fixed number of reads, whatever the
 * slot count: one `templateClauses` read for the whole slot set, one `clauses`
 * read for the clause ids whose current version is needed, one `clauseVersions`
 * read over the (clauseId, version) and pinned-id targets, and one
 * `clauseVariants` read over the linked variants. Reads past the first are
 * skipped when nothing targets them.
 *
 * Keyed by patch key, not slot name: two markers can name the same slot with
 * different version modifiers (`{{ clause("X") }}` and `{{ clause("X", "v2") }}`) and
 * resolve to different bodies.
 */
export const resolveClauseSlotSources = async (
  templateId: SafeId<"template">,
  slots: ClauseSlot[],
  scopedDb: ScopedDb,
  organizationId: SafeId<"organization">,
): Promise<Map<string, { body: ClauseBody; clause: ClauseProvenance }>> => {
  if (slots.length === 0) {
    return new Map();
  }

  const slotNames = [...new Set(slots.map((slot) => slot.name))];

  return scopedDb(async (tx) => {
    const links = await readSlotLinks({
      tx,
      templateId,
      organizationId,
      slotNames,
    });

    const linkBySlotName = new Map(links.map((link) => [link.slotName, link]));

    const targets = new Map<string, SlotTarget>();
    for (const slot of slots) {
      const link = linkBySlotName.get(slot.name);
      if (!link) {
        continue;
      }
      const target = planSlotTarget(slot, link);
      if (target) {
        targets.set(slot.patchKey, target);
      }
    }

    const currentVersionClauseIds = new Set<SafeId<"clause">>();
    const pinnedVersionIds = new Set<SafeId<"clauseVersion">>();
    const variantIds = new Set<SafeId<"clauseVariant">>();
    const versionPairs = new Map<
      string,
      { clauseId: SafeId<"clause">; version: number }
    >();

    for (const target of targets.values()) {
      switch (target.type) {
        case "variant":
          variantIds.add(target.variantId);
          break;
        case "pinnedVersion":
          pinnedVersionIds.add(target.versionId);
          break;
        case "clauseVersion":
          versionPairs.set(
            clauseVersionKey(target.clauseId, target.version),
            target,
          );
          break;
        case "currentVersion":
          currentVersionClauseIds.add(target.clauseId);
          break;
        default:
          target satisfies never;
          return panic(`Unhandled clause slot target: ${String(target)}`);
      }
    }

    const currentVersionByClauseId = new Map<SafeId<"clause">, number>();
    if (currentVersionClauseIds.size > 0) {
      const clauseRows = await tx.query.clauses.findMany({
        where: {
          id: { in: [...currentVersionClauseIds] },
          organizationId: { eq: organizationId },
        },
        columns: { id: true, currentVersion: true },
        limit: currentVersionClauseIds.size,
      });

      for (const clause of clauseRows) {
        currentVersionByClauseId.set(clause.id, clause.currentVersion);
        versionPairs.set(clauseVersionKey(clause.id, clause.currentVersion), {
          clauseId: clause.id,
          version: clause.currentVersion,
        });
      }
    }

    const versionPredicates = [...versionPairs.values()].map(
      ({ clauseId, version }) =>
        and(
          eq(clauseVersions.clauseId, clauseId),
          eq(clauseVersions.version, version),
        ),
    );
    if (pinnedVersionIds.size > 0) {
      versionPredicates.push(inArray(clauseVersions.id, [...pinnedVersionIds]));
    }

    const versionById = new Map<SafeId<"clauseVersion">, number>();
    const bodyByVersionId = new Map<SafeId<"clauseVersion">, ClauseBody>();
    const bodyByClauseVersion = new Map<string, ClauseBody>();
    if (versionPredicates.length > 0) {
      const versionRows = await boundedAll({
        invariant:
          "one version per clause and number (clause_versions_clause_version_uidx) and per id",
        max: versionPairs.size + pinnedVersionIds.size,
        table: "clause_versions",
        query: (limit) =>
          tx
            .select({
              id: clauseVersions.id,
              clauseId: clauseVersions.clauseId,
              version: clauseVersions.version,
              body: clauseVersions.body,
            })
            .from(clauseVersions)
            .where(
              and(
                eq(clauseVersions.organizationId, organizationId),
                anyOf(versionPredicates),
              ),
            )
            .limit(limit),
      });

      for (const row of versionRows) {
        versionById.set(row.id, row.version);
        bodyByVersionId.set(row.id, row.body);
        bodyByClauseVersion.set(
          clauseVersionKey(row.clauseId, row.version),
          row.body,
        );
      }
    }

    const bodyByVariantId = new Map<SafeId<"clauseVariant">, ClauseBody>();
    if (variantIds.size > 0) {
      const variantRows = await tx.query.clauseVariants.findMany({
        where: {
          id: { in: [...variantIds] },
          organizationId: { eq: organizationId },
        },
        columns: { id: true, body: true },
        limit: variantIds.size,
      });

      for (const variant of variantRows) {
        bodyByVariantId.set(variant.id, variant.body);
      }
    }

    const bodies = new Map<
      string,
      { body: ClauseBody; clause: ClauseProvenance }
    >();
    for (const slot of slots) {
      const target = targets.get(slot.patchKey);
      if (!target) {
        continue;
      }
      const body = targetBody(target, {
        currentVersionByClauseId,
        bodyByClauseVersion,
        bodyByVersionId,
        bodyByVariantId,
      });
      if (body) {
        const link = linkBySlotName.get(slot.name);
        let source: Pick<ClauseProvenance, "resolution" | "version">;
        switch (target.type) {
          case "pinnedVersion":
            source = {
              resolution: "pinned",
              version: versionById.get(target.versionId),
            };
            break;
          case "clauseVersion":
            source = { resolution: "explicit", version: target.version };
            break;
          case "variant":
            source = { resolution: "variant", version: undefined };
            break;
          case "currentVersion":
            source = {
              resolution: "latest",
              version: currentVersionByClauseId.get(target.clauseId),
            };
            break;
          default:
            target satisfies never;
            return panic("Unhandled clause slot target");
        }
        bodies.set(slot.patchKey, {
          body,
          clause: {
            slotKey: slot.patchKey,
            id: link?.clause?.id,
            name: link?.clause?.title,
            ...source,
          },
        });
      }
    }

    return bodies;
  });
};
