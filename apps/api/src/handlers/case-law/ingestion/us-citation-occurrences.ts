// parser-output-unchanged: [case-law-citations] US reporter printings change document annotations only. These jurisdictions write no citation graph rows.
// parser-output-unchanged: [case-law-citations] Single-edition documents retain the same citation scopes, scan order and annotations.
// parser-output-unchanged: [case-law-reviews] Review extraction reads the same primary sections.
/**
 * Reporter references in a decision, in the order a reader meets them, each
 * with the decision it names or the reason its text does not settle one.
 *
 * The walk visits blocks, then table cells, in document order, scans each
 * run, and hands every token to its scope's antecedent state. Once every
 * bundle is in, each occurrence reads its target from its entity, so a
 * later parallel reference that proves two printings conflict reaches every
 * occurrence of both. Everything else abstains with its reason, because a
 * wrong link reads as authority and a missing one reads as nothing.
 */

import { panic, Result, TaggedError } from "better-result";

import type { CitationScopeIndex } from "@stll/case-law-parsers/citation-scopes";
import {
  scanRun,
  US_CITATION_WORK_LIMIT,
  workBudgetExhausted,
} from "@stll/case-law-parsers/us-citation-scanner";
import type {
  BarrierKind,
  ReporterIdentityKey,
  ScannedPin,
  ScannedRun,
  UsCitationToken,
  UsCitationWorkBudgetError,
} from "@stll/case-law-parsers/us-citation-scanner";
import { pushEach } from "@stll/collections";
import type {
  DecisionIdentifiers,
  ReporterCitationIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type {
  CitationDocument,
  DocumentAst,
  Inline,
} from "@stll/legal-ast/document-ast";
import type {
  CitationUnresolvedReason,
  InlineCitationPin,
  InlineCitationTarget,
} from "@stll/legal-ast/inline";

import { annotateUsCitations } from "@/api/handlers/case-law/ingestion/us-citation-annotations";
import {
  abstainShort,
  closeClause,
  createScopeRegistry,
  recordBarrier,
  recordFull,
  resolveShort,
} from "@/api/handlers/case-law/ingestion/us-citation-antecedents";
import type {
  AntecedentContext,
  PinReporterRule,
  Reading,
  ScopeRegistry,
} from "@/api/handlers/case-law/ingestion/us-citation-antecedents";
import { createBundleGraph } from "@/api/handlers/case-law/ingestion/us-citation-bundles";
import type {
  EntityTarget,
  UsCitationBundleOverflowError,
} from "@/api/handlers/case-law/ingestion/us-citation-bundles";

/** Occurrences one decision may carry before extraction rejects it. */
export const US_CITATION_OCCURRENCE_LIMIT = 50_000;

class UsCitationOccurrenceOverflowError extends TaggedError(
  "UsCitationOccurrenceOverflowError",
)<{
  message: string;
  limit: number;
}> {}

const occurrenceOverflow = () =>
  new UsCitationOccurrenceOverflowError({
    message: `Decision exceeds ${String(US_CITATION_OCCURRENCE_LIMIT)} citation occurrences`,
    limit: US_CITATION_OCCURRENCE_LIMIT,
  });

type UsCitationForm = Exclude<UsCitationToken["kind"], "barrier">;

export type UsCitationOccurrence = {
  /** The search section carrying this block; null when none carries it. */
  sectionIndex: number | null;
  blockId: string;
  cell?: { row: number; column: number } | undefined;
  /** Half-open UTF-16 offsets on `plainTextOf` of the run's inlines. */
  start: number;
  end: number;
  /** Null outside every opinion the parser stated. */
  opinionId: string | null;
  noteId: string | null;
  form: UsCitationForm;
  target: InlineCitationTarget;
  pin?: InlineCitationPin | undefined;
};

/** One cited decision, as the citation graph records it. */
export type UsCitedDecision = {
  /** The latest full reference to it, as printed. */
  citationText: string;
  sectionIndex: number | null;
  /** Primary first, then its parallel identities. */
  identifiers: DecisionIdentifiers;
};

/** What the pass read but could not turn into a target, for recall review. */
export type UsCitationDiagnostics = {
  /** Work spent against `US_CITATION_WORK_LIMIT`. */
  work: number;
  /** Authority spans no supported grammar names, by kind. */
  barriers: Record<BarrierKind, number>;
  /** Pin lists too long for an annotation to hold; their pins are omitted. */
  overlongPins: number;
};

export type UsCitationExtraction = {
  occurrences: UsCitationOccurrence[];
  citedDecisions: UsCitedDecision[];
  documentAst: DocumentAst;
  diagnostics: UsCitationDiagnostics;
};

export type UsCitationRejection =
  | UsCitationBundleOverflowError
  | UsCitationOccurrenceOverflowError
  | UsCitationWorkBudgetError;

// ---------------------------------------------------------------------------
// The document walk

type TextRun = {
  blockId: string;
  cell?: { row: number; column: number } | undefined;
  inlines: readonly Inline[];
  registryKey: string;
  known: boolean;
  boundaries: "proven" | "unproven" | null;
  opinionId: string | null;
  noteId: string | null;
  /** The block's projected text, for locating its search section. */
  blockText: string;
};

/**
 * Every text run with its scope: the opinion the block belongs to, then its
 * note (a note without an ID is its own), or its table cell. Outside every
 * stated opinion a block is a scope by itself.
 */
const runsOf = (
  blocks: DocumentAst["blocks"],
  scopes: CitationScopeIndex | undefined,
): TextRun[] => {
  const runs: TextRun[] = [];
  for (const block of blocks) {
    const membership = scopes?.get(block.id);
    const opinionId = membership?.opinionId ?? null;
    const known = opinionId !== null;
    const boundaries = membership?.boundaries ?? null;
    const noteId =
      (block.type === "paragraph" || block.type === "table") &&
      block.note !== undefined
        ? (block.note.noteId ?? block.id)
        : null;
    const scopeKey = known ? `opinion:${opinionId}` : `block:${block.id}`;
    const noteKey = noteId === null ? "" : `\u0000note:${noteId}`;
    const shared = {
      blockId: block.id,
      known,
      boundaries,
      opinionId,
      noteId,
      blockText: block.plainText,
    };
    switch (block.type) {
      case "heading":
      case "paragraph":
        runs.push({
          ...shared,
          inlines: block.inlines,
          registryKey: `${scopeKey}${noteKey}`,
        });
        break;
      case "table":
        for (const [row, cells] of block.rows.entries()) {
          for (const [column, cell] of cells.entries()) {
            runs.push({
              ...shared,
              cell: { row, column },
              inlines: cell.inlines,
              registryKey: `${scopeKey}${noteKey}\u0000cell:${block.id}:${String(row)}:${String(column)}`,
            });
          }
        }
        break;
      case "image":
        break;
      default: {
        block satisfies never;
        return panic("Unhandled block type");
      }
    }
  }
  return runs;
};

const SECTION_PARAGRAPH_SEPARATOR = "\n\n";

/**
 * Finds each block's search section by its text, never moving backwards.
 * Sections join their blocks' texts with a blank line. Repeated text consumes
 * its next occurrence, while table-cell runs from one block share its match.
 */
const sectionLocator = (
  sections: readonly { index: number; text: string }[],
): ((run: Pick<TextRun, "blockId" | "blockText">) => number | null) => {
  const holders = new Map<string, { positions: number[]; next: number }>();
  for (const [position, section] of sections.entries()) {
    for (const paragraph of section.text.split(SECTION_PARAGRAPH_SEPARATOR)) {
      const key = paragraph.trim();
      const held = holders.get(key);
      if (held === undefined) {
        holders.set(key, { positions: [position], next: 0 });
      } else {
        held.positions.push(position);
      }
    }
  }
  let cursor = 0;
  const byBlock = new Map<string, number | null>();
  return ({ blockId, blockText }) => {
    if (byBlock.has(blockId)) {
      return byBlock.get(blockId) ?? null;
    }
    const held = holders.get(blockText.trim());
    if (held === undefined) {
      byBlock.set(blockId, null);
      return null;
    }
    while (
      (held.positions.at(held.next) ?? Number.POSITIVE_INFINITY) < cursor
    ) {
      held.next += 1;
    }
    const position = held.positions.at(held.next);
    if (position === undefined) {
      byBlock.set(blockId, null);
      return null;
    }
    held.next += 1;
    cursor = position;
    const sectionIndex = sections[position]?.index ?? null;
    byBlock.set(blockId, sectionIndex);
    return sectionIndex;
  };
};

type PendingOccurrence = Omit<UsCitationOccurrence, "target" | "pin"> &
  Reading & {
    printed: string;
    pin: ScannedPin | null;
  };

const emptyDiagnostics = (): UsCitationDiagnostics => ({
  work: 0,
  barriers: {
    statute: 0,
    electronic: 0,
    "unsupported-authority": 0,
    treatise: 0,
  },
  overlongPins: 0,
});

export type ExtractUsCitationsOptions = {
  ast: CitationDocument<DocumentAst>;
  scopes: CitationScopeIndex | undefined;
  sections: readonly { index: number; text: string }[];
  identityKey: ReporterIdentityKey;
};

type Walk = {
  context: AntecedentContext;
  pending: PendingOccurrence[];
  diagnostics: UsCitationDiagnostics;
};

/** Reads one run's events into its scope, collecting its occurrences. */
/** A run, the scope it reads into, and the search section holding it. */
type RunInScope = {
  registry: ScopeRegistry;
  run: TextRun;
  place: Pick<UsCitationOccurrence, "sectionIndex">;
};

const readRun = (
  { context, diagnostics, pending }: Walk,
  { place, registry, run }: RunInScope,
  { events, text }: ScannedRun,
): Result<void, UsCitationRejection> => {
  let after = 0;
  for (const event of events) {
    if (event.kind === "sentence-end") {
      closeClause(registry);
      continue;
    }
    const { token } = event;
    if (token.kind === "barrier") {
      diagnostics.barriers[token.barrier] += 1;
      recordBarrier(registry);
      continue;
    }
    const site = { text, after };
    after = token.end;
    const reading =
      token.kind === "full"
        ? recordFull(context, registry, token, site)
        : Result.ok(
            run.boundaries === "unproven"
              ? abstainShort(registry)
              : resolveShort(context, registry, token, site),
          );
    if (Result.isError(reading)) {
      return Result.err(reading.error);
    }
    if (token.pin?.type === "overlong") {
      diagnostics.overlongPins += 1;
    }
    pending.push({
      ...place,
      blockId: run.blockId,
      ...(run.cell === undefined ? {} : { cell: run.cell }),
      opinionId: run.opinionId,
      noteId: run.noteId,
      start: token.start,
      end: token.end,
      form: token.kind,
      printed: text.slice(token.start, token.end),
      pin: token.pin,
      ...reading.value,
    });
    if (pending.length > US_CITATION_OCCURRENCE_LIMIT) {
      return Result.err(occurrenceOverflow());
    }
    if (context.budget.spent > context.budget.limit) {
      return Result.err(workBudgetExhausted(context.budget));
    }
  }
  closeClause(registry);
  return Result.ok(undefined);
};

/**
 * Every reporter reference in the decision with its target, one cited
 * decision per identified authority, and the document annotated with them.
 * Rejected, never truncated, past the occurrence, identity or work bounds.
 */
export const extractUsCitations = ({
  ast,
  identityKey,
  scopes,
  sections,
}: ExtractUsCitationsOptions): Result<
  UsCitationExtraction,
  UsCitationRejection
> => {
  // Printings settle independently. An alternate caption or parallel cannot
  // change a primary target, and all alternates share one separate allowance.
  const primaryBudget = { limit: US_CITATION_WORK_LIMIT, spent: 0 };
  const editionBudget = { ...primaryBudget };
  const diagnostics = emptyDiagnostics();
  const occurrences: UsCitationOccurrence[] = [];
  const citedDecisions: UsCitedDecision[] = [];
  const walks: Walk[] = [];
  const bundles = new Set<EntityTarget>();
  const locateSection = sectionLocator(sections);
  const { primary, editions } = ast.parts();
  for (const blocks of [
    primary,
    ...editions.map((edition) => edition.blocks),
  ]) {
    const budget = blocks === primary ? primaryBudget : editionBudget;
    const walk: Walk = {
      context: { graph: createBundleGraph(), budget },
      pending: [],
      diagnostics,
    };
    const registries = new Map<string, ScopeRegistry>();
    for (const run of runsOf(blocks, scopes)) {
      const registry =
        registries.get(run.registryKey) ?? createScopeRegistry(run.known);
      registries.set(run.registryKey, registry);
      const scanned = scanRun(run.inlines, { identityKey, budget });
      if (Result.isError(scanned)) {
        return Result.err(scanned.error);
      }
      const carriesToken = scanned.value.events.some(
        ({ kind }) => kind === "token",
      );
      const read = readRun(
        walk,
        {
          registry,
          run,
          place: {
            sectionIndex:
              blocks === primary && carriesToken ? locateSection(run) : null,
          },
        },
        scanned.value,
      );
      if (Result.isError(read)) {
        return Result.err(read.error);
      }
    }
    walks.push(walk);
    for (const { resolution } of walk.pending) {
      if (resolution.type === "bundle") {
        bundles.add(walk.context.graph.target(resolution.bundle));
      }
    }
  }
  // Later printings can connect earlier citations. Claim connected identifiers together.
  const parallels = new Map<string, string[]>();
  for (const target of bundles) {
    if (target.status === "identified" && target.bases.length > 1) {
      const keys = target.bases.map(({ key }) => key);
      for (const key of keys) {
        const group = parallels.get(key);
        if (group === undefined) {
          parallels.set(key, [...keys]);
        } else {
          pushEach(group, keys);
        }
      }
    }
  }
  const seen = new Map<string, EntityTarget>();
  for (const [i, walk] of walks.entries()) {
    settle(walk, { occurrences, citedDecisions, seen, parallels }, i === 0);
    if (occurrences.length > US_CITATION_OCCURRENCE_LIMIT) {
      return Result.err(occurrenceOverflow());
    }
  }
  const annotated = annotateUsCitations(ast, occurrences, {
    primary: primaryBudget,
    editions: editionBudget,
  });
  if (Result.isError(annotated)) {
    return Result.err(annotated.error);
  }
  diagnostics.work = primaryBudget.spent + editionBudget.spent;
  return Result.ok({
    occurrences,
    citedDecisions,
    documentAst: annotated.value,
    diagnostics,
  });
};

// ---------------------------------------------------------------------------
// Settling targets

const pinReporterOf = (
  rule: PinReporterRule,
  target: EntityTarget,
): ReporterCitationIdentifier | undefined => {
  if (target.status !== "identified") {
    return undefined;
  }
  switch (rule.type) {
    case "base":
      return rule.base.identifier;
    case "single":
      return target.bases.length === 1 ? target.bases[0].identifier : undefined;
    case "edition":
      return target.bases.find(
        (base) =>
          base.volume === rule.volume && rule.editions.includes(base.edition),
      )?.identifier;
    case "none":
      return undefined;
    default: {
      rule satisfies never;
      return panic("Unhandled pin reporter rule");
    }
  }
};

type Settled = Pick<UsCitationExtraction, "occurrences" | "citedDecisions"> & {
  seen: Map<string, EntityTarget>;
  parallels: Map<string, string[]>;
};

const settle = (
  { context: { graph }, pending }: Walk,
  { occurrences, citedDecisions, seen, parallels }: Settled,
  isPrimary: boolean,
): void => {
  const latestFull = new Map<number, UsCitedDecision>();
  for (const occurrence of pending) {
    const {
      pin,
      pinReporter,
      printed: _printed,
      resolution,
      ...place
    } = occurrence;
    const entity: EntityTarget | null =
      resolution.type === "bundle" ? graph.target(resolution.bundle) : null;
    let target: InlineCitationTarget;
    if (resolution.type === "unresolved") {
      target = { status: "unresolved", reason: resolution.reason };
    } else if (entity?.status === "identified") {
      const [primary, ...rest] = entity.bases;
      const owner = seen.get(primary.key);
      if (!owner) {
        const keys = new Set([primary.key]);
        for (const key of keys) {
          seen.set(key, entity);
          const aliases = parallels.get(key);
          if (aliases !== undefined) {
            for (const alias of aliases) {
              keys.add(alias);
            }
          }
        }
      } else if (!isPrimary && owner !== entity) {
        continue;
      }
      target = {
        status: "identified",
        identifiers: [primary.identifier, ...rest.map((b) => b.identifier)],
      };
      if (occurrence.form === "full") {
        latestFull.set(graph.root(resolution.bundle), {
          citationText: occurrence.printed,
          sectionIndex: occurrence.sectionIndex,
          identifiers: target.identifiers,
        });
      }
    } else {
      target = { status: "unresolved", reason: "conflicting-parallels" };
    }
    const reporter =
      entity === null ? undefined : pinReporterOf(pinReporter, entity);
    occurrences.push({
      ...place,
      target,
      ...(pin?.type === "pin"
        ? {
            pin: {
              raw: pin.raw,
              parts: pin.parts,
              ...(reporter === undefined ? {} : { reporter }),
            },
          }
        : {}),
    });
  }
  pushEach(citedDecisions, latestFull.values());
};

/** How many annotations abstained, by reason: the recall these rules trade. */
export const countUnresolvedTargets = (
  occurrences: readonly UsCitationOccurrence[],
): Record<CitationUnresolvedReason, number> => {
  const counts = new Map<CitationUnresolvedReason, number>([
    ["missing-antecedent", 0],
    ["ambiguous-antecedent", 0],
    ["ambiguous-reporter", 0],
    ["authority-barrier", 0],
    ["scope-unknown", 0],
    ["conflicting-parallels", 0],
  ]);
  for (const { target } of occurrences) {
    if (target.status === "unresolved") {
      counts.set(target.reason, (counts.get(target.reason) ?? 0) + 1);
    }
  }
  return {
    "missing-antecedent": counts.get("missing-antecedent") ?? 0,
    "ambiguous-antecedent": counts.get("ambiguous-antecedent") ?? 0,
    "ambiguous-reporter": counts.get("ambiguous-reporter") ?? 0,
    "authority-barrier": counts.get("authority-barrier") ?? 0,
    "scope-unknown": counts.get("scope-unknown") ?? 0,
    "conflicting-parallels": counts.get("conflicting-parallels") ?? 0,
  };
};
