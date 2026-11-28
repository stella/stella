// One document onto one template, end to end: read both, infer or check the
// profile, read the document's roles, numbering and cross-references, settle
// the open decisions, build the plan and have the engine apply it.
//
// The engine is the judge. When it refuses a plan for something one block
// asks for (a label it will not strip, a reference span it cannot turn into
// a field), or its report shows a paragraph that would print another number
// than the source, the plan is rebuilt without that request and applied
// again: the block keeps its typed label, the reference stays text. The
// document is never forced through; a refusal with no such way out is
// returned as it is.
//
// A label the source shows is never dropped. A paragraph's list prints it,
// or it is written as text in front of the paragraph; a plan or an output
// that would do neither is refused, and so is a label that cannot stand as
// text.

import { panic, Result, TaggedError } from "better-result";

import { declareFingerprintFields } from "@stll/errors";

import {
  acceptDecisions,
  collectAmbiguities,
} from "@/api/lib/templates/house-style/ambiguity";
import type {
  AmbiguityItem,
  AmbiguityResolver,
} from "@/api/lib/templates/house-style/ambiguity";
import { closeNumberParts } from "@/api/lib/templates/house-style/designators";
import {
  TemplateEngineError,
  textFieldsOf,
} from "@/api/lib/templates/house-style/folio-contract";
import type {
  DocxBlockManifest,
  TemplateEngineRefusal,
  TemplatePlan,
  TemplatePlanEngine,
  TemplatePlanReport,
  TrackedChangesChoice,
} from "@/api/lib/templates/house-style/folio-contract";
import { buildLabelIndex } from "@/api/lib/templates/house-style/label-index";
import { buildTemplatePlan } from "@/api/lib/templates/house-style/plan-builder";
import type {
  FormattingNote,
  PlannedLabelIssue,
} from "@/api/lib/templates/house-style/plan-builder";
import type {
  NumberingMode,
  PlanLanguages,
} from "@/api/lib/templates/house-style/plan-numbering";
import { detectReferences } from "@/api/lib/templates/house-style/reference-detector";
import { findTopicSuspicions } from "@/api/lib/templates/house-style/reference-suspicions";
import {
  isBulleted,
  proposeBlockRoles,
} from "@/api/lib/templates/house-style/role-proposer";
import type { HouseStyleRole } from "@/api/lib/templates/house-style/role-proposer";
import {
  inferTemplateProfile,
  validateTemplateProfile,
} from "@/api/lib/templates/house-style/template-profile";
import type {
  TemplateProfile,
  TemplateProfileIssue,
} from "@/api/lib/templates/house-style/template-profile";

/** Kinds of field that print a number they count themselves. */
const SELF_NUMBERING_KINDS = /^AUTONUM(?:LGL|OUT)?$/u;

type ReferenceResult = TemplatePlanReport["references"]["results"][number];

/**
 * Whether the source vouches for a field the plan kept from it, to a
 * paragraph whose number a field counts. The engine cannot say what such
 * a number reads. But the plan keeps such a field only where it places
 * every paragraph that counts one, so where the template brings no field
 * of that kind along, the output counts the same fields in the same order
 * as the source and the field shows what it showed there.
 */
const vouchedBySource = (
  manifest: DocxBlockManifest,
  report: TemplatePlanReport,
  { blockId, targetBlockId, expectedText }: ReferenceResult,
): boolean => {
  const block = manifest.blocks.find(({ id }) => id === blockId);
  const target = manifest.blocks.find(({ id }) => id === targetBlockId);
  return (
    target?.selfNumbers !== undefined &&
    block !== undefined &&
    textFieldsOf(block).some(
      ({ start, end, targetBlockId: cited }) =>
        cited === targetBlockId &&
        block.text.slice(start, end) === expectedText,
    ) &&
    !report.leftovers.fields.some(({ kind }) => SELF_NUMBERING_KINDS.test(kind))
  );
};

/** Whether a reference result is of a field the plan wrote as a PAGEREF. */
const isPageReference = (
  { references }: TemplatePlan,
  { blockId, targetBlockId, expectedText }: ReferenceResult,
): boolean =>
  references?.some(
    (reference) =>
      reference.field === "PAGEREF" &&
      reference.blockId === blockId &&
      reference.targetBlockId === targetBlockId &&
      reference.expectedText === expectedText,
  ) === true;

/**
 * Whether a reference's field text is contradicted: neither the engine nor
 * the source vouches for it. A page reference shows a page, which the
 * output's layout gives when it opens: no text vouches for it, and none
 * has to.
 */
const contradicted = (
  manifest: DocxBlockManifest,
  report: TemplatePlanReport,
  plan: TemplatePlan,
  result: ReferenceResult,
): boolean =>
  !isPageReference(plan, result) &&
  result.predictedText !== result.expectedText &&
  !(result.predictedText === null && vouchedBySource(manifest, report, result));

/** Applies of one document; each repair costs one. */
const ATTEMPTS_MAX = 8;

type RepairCause =
  | TemplateEngineRefusal
  /** The output would print another label than the source. */
  | "labelDiffers"
  /** A field's cached text is not what its target's label gives. */
  | "fieldTextDiffers"
  /** The engine could not say what the target's label gives the field. */
  | "fieldTextUnverified";

type PageCounts =
  | { status: "measured"; source: number; output: number }
  /** No layout backend, or it could not lay one of the two out. */
  | { status: "notMeasured" };

/** What the engine did, read off its report. */
type FormattingOutcome = {
  attempts: number;
  /** What was taken out of the plan for the engine to accept it. */
  repairs: { cause: RepairCause; blockId: string }[];
  footnotes: { source: number; output: number };
  endnotes: { source: number; output: number };
  frozenFields: number;
  liveFields: number;
  fillerLeft: number;
  droppedComments: number;
  droppedSectionBreaks: number;
  pages: PageCounts;
};

export class TemplateProfileRejectedError extends TaggedError(
  "TemplateProfileRejectedError",
)<{
  message: string;
  issues: TemplateProfileIssue[];
}> {}

/** Labels kept per error; a document rarely has more to show. */
const LABEL_ISSUES_MAX = 50;

/** The output would not show a label the source shows. Nothing is
 *  returned for such a document. */
export class TemplateLabelsNotKeptError extends TaggedError(
  "TemplateLabelsNotKeptError",
)<{
  message: string;
  /** `planned`: the plan was not applied. `applied`: the engine's report
   *  showed it and no repair was left. */
  phase: "planned" | "applied";
  issues: PlannedLabelIssue[];
}> {
  static {
    declareFingerprintFields(this, ["phase"]);
  }
}

type FormatOptions = {
  engine: TemplatePlanEngine;
  source: Uint8Array;
  template: Uint8Array;
  /** A confirmed profile; inferred from the template when absent. */
  profile?: TemplateProfile;
  mode: NumberingMode;
  resolveAmbiguities: AmbiguityResolver;
  /** What to do with a document's tracked changes: format one view of it,
   *  or keep the changes as changes in the output (`keep`), refused by
   *  name when the document tracks something the output cannot carry. Left
   *  out, every change is accepted and the note says so. */
  trackedChanges?: TrackedChangesChoice;
  /** The languages of the document and of the template, when known: a
   *  template in another language is used as the closest one, and the note
   *  says so. */
  languages?: PlanLanguages;
};

export type Formatted = {
  docx: Uint8Array;
  /** The source as it was formatted: the chosen view of a document with
   *  tracked changes, the accepted one when the changes are kept. The
   *  note's block ids are ids of its blocks. */
  manifest: DocxBlockManifest;
  plan: TemplatePlan;
  profile: TemplateProfile;
  note: FormattingNote;
  outcome: FormattingOutcome;
  /** The role questions no answer decided: each block and the roles it was
   *  offered, the one it was placed as first. */
  roleQuestions: RoleQuestion[];
};

type RoleQuestion = { blockId: string; options: HouseStyleRole[] };

type Exclusions = {
  numbering: Set<string>;
  marks: Set<string>;
  targets: Set<string>;
  merges: Set<string>;
};

/** Which request of a block a refusal takes back; null when none does. */
const exclusionFor = (
  refusal: TemplateEngineRefusal,
): keyof Exclusions | null => {
  switch (refusal) {
    case "strip-label-mismatch":
      return "numbering";
    case "merge-invalid":
      return "merges";
    case "reference-span-invalid":
    case "reference-target-unplaced":
    case "highlight-span-invalid":
      return "marks";
    // Writing the label as text was the way out already; a file that
    // cannot be opened or an output that did not hold up leaves nothing of
    // the plan to take back.
    case "label-not-writable":
    case "tracked-changes":
    case "unsupported-content":
    case "archive-unreadable":
    case "verification-failed":
    case "other":
      return null;
    default: {
      refusal satisfies never;
      return panic("Unhandled refusal");
    }
  }
};

const numberedBlockIds = ({ body }: TemplatePlan): Set<string> => {
  const ids = new Set<string>();
  for (const item of body) {
    if (item.kind !== "source") {
      continue;
    }
    // `null` takes a paragraph out of its list; absent leaves it to its
    // style. Neither is a number the plan asked for.
    if (typeof item.numbering === "object" && item.numbering !== null) {
      ids.add(item.blockId);
    }
    if (item.nested !== undefined) {
      for (const nested of item.nested) {
        if (typeof nested.numbering === "object" && nested.numbering !== null) {
          ids.add(nested.blockId);
        }
      }
    }
  }
  return ids;
};

/**
 * Numbered paragraphs whose output label is not the source's. A bullet is
 * held to being one, not to its glyph: the same mark reads as another
 * character in another font.
 */
const changedLabels = (
  plan: TemplatePlan,
  { blocks }: TemplatePlanReport,
  bullets: ReadonlySet<string>,
): string[] => {
  const numbered = numberedBlockIds(plan);
  return blocks
    .filter(
      ({ blockId, sourceLabel, outputLabel }) =>
        numbered.has(blockId) &&
        !bullets.has(blockId) &&
        // A list level that prints nothing shows no label to hold the
        // output to: the paragraph's typed label is checked as it is
        // stripped.
        sourceLabel !== null &&
        sourceLabel.trim() !== "" &&
        // A number typed with blanks between its parts is printed closed up.
        closeNumberParts(sourceLabel.trim()) !== (outputLabel ?? "").trim(),
    )
    .map(({ blockId }) => blockId);
};

/**
 * The placed paragraphs of an output that do not show the label the source
 * shows: no list prints it and it is not written as text. The house scheme
 * renumbers on purpose, so there another label counts as shown.
 */
const unkeptLabels = (
  mode: NumberingMode,
  { blocks }: TemplatePlanReport,
  bullets: ReadonlySet<string>,
): PlannedLabelIssue[] => {
  const issues: PlannedLabelIssue[] = [];
  for (const block of blocks) {
    const typed = (block.sourceLabel ?? "").trim();
    // A label the list prints is held to the number closed up.
    const source =
      (block.outputLabel ?? "").trim() === "" ? typed : closeNumberParts(typed);
    if (block.disposition === "omitted" || source === "") {
      continue;
    }
    const printed = (block.outputLabel ?? "").trim();
    const written = (block.labelAsText ?? "").trim();
    if (printed === "" && written === "") {
      issues.push({ blockId: block.blockId, kind: "lost" });
    } else if (bullets.has(block.blockId) && printed !== "") {
      // A bullet that is still a bullet kept what it shows.
    } else if (
      (written !== "" && (written !== source || printed !== "")) ||
      (written === "" && mode === "keepSource" && printed !== source)
    ) {
      issues.push({ blockId: block.blockId, kind: "differs" });
    }
  }
  return issues;
};

const bulletIdsOf = ({ blocks }: DocxBlockManifest): Set<string> =>
  new Set(blocks.filter((block) => isBulleted(block)).map(({ id }) => id));

const sum = (entries: readonly { count: number }[]): number =>
  entries.reduce((total, { count }) => total + count, 0);

/** The note says what the output's headers kept of the source's and what
 *  they left out, where the source's headers held anything. */
const withSourceHeaders = (
  note: FormattingNote,
  { sourceHeaders }: TemplatePlanReport,
): FormattingNote => {
  if (
    sourceHeaders === undefined ||
    (sourceHeaders.kept.length === 0 &&
      Object.values(sourceHeaders.leftOut).every((count) => count === 0))
  ) {
    return note;
  }
  return {
    ...note,
    items: [...note.items, { kind: "sourceHeaders", ...sourceHeaders }],
  };
};
/** The note says how many links of the source to a place in itself the
 *  output shows as plain text. */
const withInternalLinks = (
  note: FormattingNote,
  { dropped }: TemplatePlanReport,
): FormattingNote =>
  dropped.internalHyperlinks === 0
    ? note
    : {
        ...note,
        items: [
          ...note.items,
          { kind: "internalLinksAsText", links: dropped.internalHyperlinks },
        ],
      };

/** The note says how many of the source's comments the output carries and
 *  how many had no place, where the source has any. */
const withSourceComments = (
  note: FormattingNote,
  { sourceComments }: TemplatePlanReport,
): FormattingNote =>
  sourceComments === undefined ||
  (sourceComments.kept === 0 && sourceComments.leftOut === 0)
    ? note
    : {
        ...note,
        items: [...note.items, { kind: "sourceComments", ...sourceComments }],
      };

/** The note says which fields of the source the output shows as text. */
const withFieldsAsText = (
  note: FormattingNote,
  { dropped }: TemplatePlanReport,
): FormattingNote =>
  dropped.sourceFields.length === 0
    ? note
    : {
        ...note,
        items: [
          ...note.items,
          { kind: "fieldsAsText", fields: [...dropped.sourceFields] },
        ],
      };

/** What the engine's report counts for the outcome of a formatting. */
const leftOf = ({
  footnotes,
  endnotes,
  leftovers,
  dropped,
}: TemplatePlanReport): Omit<
  FormattingOutcome,
  "attempts" | "repairs" | "pages"
> => ({
  footnotes,
  endnotes,
  frozenFields: sum(leftovers.frozenFields),
  liveFields: sum(leftovers.fields),
  fillerLeft: sum(leftovers.filler),
  droppedComments: dropped.comments,
  droppedSectionBreaks: dropped.sectionBreaks,
});

/** The role questions no answer decided, with the roles each was offered. */
const roleQuestionsLeft = (
  open: readonly AmbiguityItem[],
  decisions: ReadonlyMap<string, string>,
): RoleQuestion[] =>
  open.flatMap((item) =>
    item.kind === "blockRole" && !decisions.has(item.id)
      ? [
          {
            blockId: item.blockId,
            options: item.options.map(({ role }) => role),
          },
        ]
      : [],
  );

/** Source and output page counts, when the engine can lay both out. */
const measurePages = async (
  engine: TemplatePlanEngine,
  source: Uint8Array,
  output: Uint8Array,
): Promise<PageCounts> => {
  if (engine.layout === undefined) {
    return { status: "notMeasured" };
  }
  const [before, after] = await Promise.all([
    engine.layout(source),
    engine.layout(output),
  ]);
  return before.isOk() && after.isOk()
    ? {
        status: "measured",
        source: before.value.pages,
        output: after.value.pages,
      }
    : { status: "notMeasured" };
};

/**
 * The manifest a document is formatted from. One that tracks changes is
 * read again as the caller asks: in one view, or with the changes kept.
 * When nobody chooses, every change is accepted.
 *
 * A reading that keeps the changes comes with the document as it reads
 * with them rejected: a citation becomes a field only where its target
 * shows the same number in both.
 */
const readView = async (
  engine: TemplatePlanEngine,
  source: Uint8Array,
  asRead: DocxBlockManifest,
  view: TrackedChangesChoice | undefined,
): Promise<
  Result<
    { manifest: DocxBlockManifest; rejectedView?: DocxBlockManifest },
    TemplateEngineError
  >
> => {
  if (asRead.trackedChanges === 0) {
    return Result.ok({ manifest: asRead });
  }
  const viewed = await engine.analyze(source, {
    trackedChanges: view ?? "accept",
  });
  if (viewed.isErr() || viewed.value.trackedChangesKept === undefined) {
    return viewed.map((manifest) => ({ manifest }));
  }
  const rejected = await engine.analyze(source, { trackedChanges: "reject" });
  return rejected.map((rejectedView) => ({
    manifest: viewed.value,
    rejectedView,
  }));
};

/**
 * Formats `source` onto `template`. Returns the output with the plan that
 * produced it, the profile used, and the note data a formatting note is
 * written from.
 */
export const formatOntoTemplate = async ({
  engine,
  source,
  template,
  profile: confirmed,
  mode,
  resolveAmbiguities,
  trackedChanges,
  languages,
}: FormatOptions): Promise<
  Result<
    Formatted,
    | TemplateEngineError
    | TemplateProfileRejectedError
    | TemplateLabelsNotKeptError
  >
> => {
  const [analyzed, inspected, highlighted] = await Promise.all([
    engine.analyze(source),
    engine.inspect(template),
    engine.highlightColors(source),
  ]);
  if (analyzed.isErr()) {
    return Result.err(analyzed.error);
  }
  if (inspected.isErr()) {
    return Result.err(inspected.error);
  }
  if (highlighted.isErr()) {
    return Result.err(highlighted.error);
  }
  const viewed = await readView(engine, source, analyzed.value, trackedChanges);
  if (viewed.isErr()) {
    return Result.err(viewed.error);
  }
  const { manifest, rejectedView } = viewed.value;
  const profile = confirmed ?? inferTemplateProfile(inspected.value);
  const issues = validateTemplateProfile(profile, inspected.value).filter(
    ({ severity }) => severity === "error",
  );
  if (issues.length > 0) {
    return Result.err(
      new TemplateProfileRejectedError({
        message: "The template profile does not fit the template",
        issues,
      }),
    );
  }

  const index = buildLabelIndex(manifest);
  const bullets = bulletIdsOf(manifest);
  const roles = proposeBlockRoles({ manifest, index });
  const { references } = detectReferences(manifest, index);
  const suspicions = findTopicSuspicions({ manifest, index, references });
  const open = collectAmbiguities({ references, roles });
  // The resolver works on a copy: an answer is checked against the options
  // that were offered, not against what the resolver left in its items.
  const decisions = acceptDecisions(
    open,
    await resolveAmbiguities(structuredClone(open)),
  );
  const roleItems = open.filter(
    (item): item is Extract<AmbiguityItem, { kind: "blockRole" }> =>
      item.kind === "blockRole",
  );

  const exclusions: Exclusions = {
    numbering: new Set(),
    marks: new Set(),
    targets: new Set(),
    merges: new Set(),
  };
  const repairs: FormattingOutcome["repairs"] = [];
  /** Records a repair; false when it was already made and did not help. */
  const exclude = (
    kind: keyof Exclusions,
    blockId: string,
    cause: RepairCause,
  ): boolean => {
    if (exclusions[kind].has(blockId)) {
      return false;
    }
    exclusions[kind].add(blockId);
    repairs.push({ cause, blockId });
    return true;
  };

  let attempts = 0;
  /** The apply whose report asked for no further repair. */
  let settled:
    | {
        built: ReturnType<typeof buildTemplatePlan>;
        docx: Uint8Array;
        report: TemplatePlanReport;
      }
    | undefined;
  while (settled === undefined && attempts < ATTEMPTS_MAX) {
    attempts += 1;
    const built = buildTemplatePlan({
      manifest,
      profile,
      references,
      roles,
      mode,
      index,
      decisions,
      roleItems,
      suspicions,
      exclusions,
      sourceHighlightColors: highlighted.value,
      trackedChangesStated: trackedChanges !== undefined,
      rejectedView,
      ...(languages === undefined ? {} : { languages }),
    });
    if (built.labelsNotKept.length > 0) {
      return Result.err(
        new TemplateLabelsNotKeptError({
          message: "The plan would not show a label the document shows",
          phase: "planned",
          issues: built.labelsNotKept.slice(0, LABEL_ISSUES_MAX),
        }),
      );
    }
    // Each attempt is built from the engine's answer to the one before.
    const applied = await engine.apply({
      source,
      template,
      plan: built.plan,
      fillerStrings: profile.fillerStrings,
    });
    if (applied.isErr()) {
      const { reason, blockId } = applied.error;
      const kind = exclusionFor(reason);
      if (
        kind === null ||
        blockId === undefined ||
        !exclude(kind, blockId, reason)
      ) {
        return Result.err(applied.error);
      }
      continue;
    }
    const { docx, report } = applied.value;
    let repaired = false;
    // The house scheme renumbers on purpose.
    for (const blockId of mode === "keepSource"
      ? changedLabels(built.plan, report, bullets)
      : []) {
      repaired = exclude("numbering", blockId, "labelDiffers") || repaired;
    }
    for (const result of report.references.results) {
      const { targetBlockId, predictedText } = result;
      if (contradicted(manifest, report, built.plan, result)) {
        const cause =
          predictedText === null ? "fieldTextUnverified" : "fieldTextDiffers";
        repaired = exclude("targets", targetBlockId, cause) || repaired;
      }
    }
    if (repaired) {
      continue;
    }
    // Nothing is left to take back, so what the report shows is final.
    const unkept = unkeptLabels(mode, report, bullets);
    if (unkept.length > 0) {
      return Result.err(
        new TemplateLabelsNotKeptError({
          message: "The output would not show a label the document shows",
          phase: "applied",
          issues: unkept.slice(0, LABEL_ISSUES_MAX),
        }),
      );
    }
    settled = { built, docx, report };
  }
  // An output whose report still asks for a repair prints a number or a
  // field text the source does not: it is not returned.
  if (settled === undefined) {
    return Result.err(
      new TemplateEngineError({
        message: "The plan did not settle within the applies allowed",
        reason: "other",
      }),
    );
  }

  const { built, docx, report } = settled;
  const pages = await measurePages(engine, source, docx);
  return Result.ok({
    docx,
    manifest,
    plan: built.plan,
    profile,
    note: withInternalLinks(
      withFieldsAsText(
        withSourceComments(withSourceHeaders(built.note, report), report),
        report,
      ),
      report,
    ),
    outcome: { attempts, repairs, ...leftOf(report), pages },
    roleQuestions: roleQuestionsLeft(open, decisions),
  });
};
