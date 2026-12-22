// Turns the readings of one document (roles, its own numbering, its
// cross-references) and a template profile into the plan the engine applies.
// The plan carries block ids, styles, list levels and spans, never text: the
// engine copies the text from the source and refuses a plan that would lose
// or change any of it.
//
// Numbering keeps the source's designators by default. A template level is
// patched to print what the source prints (`Článek %1.` in roman numerals
// where the template has `Čl. %1`), each numbered paragraph restarts its
// level wherever the source's count differs, and a label no level can print
// stays typed text in an unnumbered paragraph.

import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { maxOf, minOf, pushEach } from "@stll/collections";

import {
  roleItemId,
  scopeItemId,
  targetItemId,
} from "@/api/lib/templates/house-style/ambiguity";
import type { AmbiguityItem } from "@/api/lib/templates/house-style/ambiguity";
import { closeNumberParts } from "@/api/lib/templates/house-style/designators";
import { isStrippableLabel } from "@/api/lib/templates/house-style/folio-contract";
import type {
  DocxBlock,
  DocxBlockManifest,
  DocxSection,
  DocxTabStop,
  SourceCommentsReport,
  SourceHeadersReport,
  TemplatePlan,
  TemplatePlanAlignment,
  TemplatePlanHighlight,
  TemplatePlanIndent,
  TemplatePlanNestedParagraph,
  TemplatePlanNumbering,
  TemplatePlanNumberingPatch,
  TemplatePlanReference,
  TemplatePlanSection,
  TemplatePlanSourceItem,
  TemplatePlanSpacing,
  TemplatePlanTabStop,
  TrackedChanges,
  TrackedChangesView,
} from "@/api/lib/templates/house-style/folio-contract";
import { readHeadLines } from "@/api/lib/templates/house-style/head-fields";
import type { HeadField } from "@/api/lib/templates/house-style/head-fields";
import {
  buildLabelIndex,
  CONTENTS_CAPTION,
  isRunningText,
  printedLabel,
} from "@/api/lib/templates/house-style/label-index";
import type {
  LabelEntry,
  LabelIndex,
} from "@/api/lib/templates/house-style/label-index";
import { readLetterHead } from "@/api/lib/templates/house-style/letter-head";
import {
  labelOrdinalOf,
  levelOfPlaceholder,
  levelsInLanguage,
  numberPlacements,
  ordinalOf,
  OWN_COUNTER,
  patternOf,
  plannedLabelOf,
} from "@/api/lib/templates/house-style/plan-numbering";
import type {
  LabelKeptReason,
  LabelPattern,
  ListLevelFormat,
  NumberingMode,
  OutlineLevels,
  Placement,
  PlanLanguages,
} from "@/api/lib/templates/house-style/plan-numbering";
import type { DetectedReference } from "@/api/lib/templates/house-style/reference-detector";
import {
  selectLabelField,
  selectReferenceField,
  showsBareNumber,
} from "@/api/lib/templates/house-style/reference-fields";
import type { ReferenceSuspicion } from "@/api/lib/templates/house-style/reference-suspicions";
import {
  HOUSE_STYLE_ROLES,
  isBlankParagraph,
  isBulleted,
  isSetAsTitle,
  isSignatureLine,
} from "@/api/lib/templates/house-style/role-proposer";
import type {
  HouseStyleRole,
  RoleProposal,
} from "@/api/lib/templates/house-style/role-proposer";
import { LEVEL_ROLES } from "@/api/lib/templates/house-style/template-profile";
import type {
  AnnexRoles,
  ProfileListLevel,
  ProfileRoleTarget,
  TemplateHealthFinding,
  TemplatePage,
  TemplateProfile,
} from "@/api/lib/templates/house-style/template-profile";
import {
  numberShown,
  numbersWhenRejected,
} from "@/api/lib/templates/house-style/tracked-views";

/** The share of automatic labels that may go unread before a reference
 *  without a target stops being marked as one. */
const UNREAD_LABELS_SHARE_MAX = 0.2;

/** Highlights for a reference that reads as internal and has no target to
 *  link, most wanted first. The document's own highlights mark blanks to
 *  fill; the first colour it does not use tells the two apart. */
const UNRESOLVED_REFERENCE_HIGHLIGHTS = [
  "cyan",
  "magenta",
  "green",
  "yellow",
  "red",
  "lightGray",
] as const;

type UnlinkedReason =
  /** The document has no provision the designator names. */
  | "unresolved"
  /** Several provisions fit and none was chosen. */
  | "ambiguous"
  /** Internal or external was not decided. */
  | "undecidedScope"
  /** The target keeps its typed label, or has none a field could show. */
  | "targetNotNumbered"
  /** The target is an annex whose number is typed text: no field can keep
   *  a reference to it current (a bookmark around typed digits goes stale
   *  without a sign when a digit is typed at its end). */
  | "annexTyped"
  /** The field would show another text than the source prints. */
  | "designatorMismatch"
  /** The target's level prints words with punctuation (`Čl. 3`,
   *  `Příloha č. 2`); a field drops the words and keeps the punctuation,
   *  so it would show `.2`. And the citation does not print those words
   *  itself (`článku 3`), so no field stands for word and number either. */
  | "punctuatedLevelWords"
  /** The citation prints the label's words in a spelling no field gives
   *  back: lower case in front of a roman number (`čl. IV`). */
  | "caseNotReproducible"
  /** The citation prints the label's words with another blank than the
   *  label (a no-break space for a plain one); a field would change it. */
  | "blankDiffers"
  /** The reference stands in the paragraph it names. */
  | "sameParagraph"
  /** The span cannot carry a field: it lies in a stripped label or in a
   *  block the plan does not place, or the engine refused it. */
  | "notPlaceable"
  /** A tracked change the output keeps lies in the citation or touches
   *  it: a field would replace the change with its own text. */
  | "trackedChange"
  /** The output keeps the tracked changes, and with them rejected the
   *  target shows another number than now (a clause was inserted or
   *  deleted in front of it) or is not there: a field would follow its
   *  target and show a number the source does not print in that view. */
  | "renumberedWhenRejected";

export type FormattingNoteItem =
  | {
      kind: "referenceUnlinked";
      blockId: string;
      start: number;
      end: number;
      reason: UnlinkedReason;
      highlighted: boolean;
      /** The house scheme gave the cited provision another number and no
       *  field stands in for the typed one: the citation reads wrong until
       *  a person corrects it. Always highlighted. */
      targetRenumbered?: true;
    }
  | {
      kind: "referenceSuspected";
      blockId: string;
      start: number;
      end: number;
      citedBlockId: string;
      suggestedBlockId: string;
      confidence: number;
    }
  /** A number field of the source shows another number than the
   *  paragraph it points at has: its text was written before that paragraph
   *  was renumbered and the field was not updated. */
  | {
      kind: "referenceStale";
      blockId: string;
      start: number;
      end: number;
      targetBlockId: string;
      shown: string;
      current: string;
    }
  /** A typed label stays text; the paragraph joins no list. */
  | { kind: "labelKeptAsText"; blockId: string; reason: LabelKeptReason }
  /** Automatic numbering converted to text: no list of the template prints
   *  the label, so it is written in front of the paragraph, which joins no
   *  list. */
  | { kind: "labelConvertedToText"; blockId: string; reason: LabelKeptReason }
  | { kind: "roleWithoutStyle"; role: HouseStyleRole; blocks: number }
  /** The rules were unsure what these paragraphs are and nobody decided:
   *  `blocks` paragraphs in a row from `blockId` to `lastBlockId` were
   *  placed as `role` in `styleId`, and their next likeliest reading,
   *  `alternative`, would have set them in `alternativeStyleId`. */
  | {
      kind: "roleUncertain";
      blockId: string;
      lastBlockId: string;
      blocks: number;
      role: HouseStyleRole;
      styleId: string | null;
      alternative: HouseStyleRole;
      alternativeStyleId: string;
    }
  /** The source tracked changes and was formatted in one view of them: the
   *  output carries no revision. `stated` is false when nobody chose and
   *  every change was accepted. */
  | ({
      kind: "trackedChangesResolved";
      view: TrackedChangesView;
      stated: boolean;
    } & TrackedChanges)
  /** The source tracked changes and the output keeps them as the changes
   *  they are, by their authors and dates. Change tracking is switched off
   *  in the output, so the new formatting is no change of anybody's. The
   *  counts are what the source tracks; formatting changes it recorded are
   *  not carried. `notCarried` counts the changes in paragraphs the output
   *  does not have: blank lines and the lines of the source's own table of
   *  contents. */
  | ({ kind: "trackedChangesKept"; notCarried: number } & TrackedChanges)
  /** `blocks` paragraphs numbered like articles are running text: they
   *  keep their numbers and are set as clauses, not as headings. */
  | { kind: "articlesSetAsText"; blocks: number }
  /** The source starts a page in front of this block and the output does
   *  not: a table cannot be told to start one. */
  | { kind: "pageStartNotKept"; blockId: string; reason: "table" }
  /** The source starts a page between an article's heading and the block
   *  it heads. The output starts it in front of the heading (`blockId`):
   *  a heading does not end a page. */
  | { kind: "pageStartMoved"; blockId: string; fromBlockId: string }
  /** The source starts a page in front of this block and the output does
   *  not. `opensNoPart`: the block opens no part of the document (a title
   *  page, an article, an annex, the signatures, a section), so the start
   *  was there to fit the source's pages and would leave a page part empty.
   *  `templateFlowsOn`: the start stood between the front matter and the
   *  first article, where the template's own sample runs on. */
  | {
      kind: "pageStartDropped";
      blockId: string;
      reason: "opensNoPart" | "templateFlowsOn";
    }
  /** A section of the source ends after this block and the next one's
   *  layout is not carried over: it begins on the same page (`continuous`,
   *  `nextColumn`), or its page or its columns are other than the
   *  document's first section has. A section that begins on a new page
   *  still begins one. */
  | {
      kind: "sectionLayoutNotKept";
      afterBlockId: string;
      start: DocxSection["start"];
      pageDiffers: boolean;
      columns: number;
    }
  /** The output keeps the spacing of a justified line that ends in a
   *  manual line break, which the template's settings would stretch to the
   *  margin: because the source's settings kept it (`source`), or because
   *  `blocks` paragraphs with such a break are justified here and were not
   *  in the source, or got their break by being joined (`justifiedHere`).
   *  The setting is the document's: `alreadyStretched` paragraphs showed
   *  the stretched line in the source and lose it with the others. */
  | {
      kind: "lineBreakSpacingKept";
      reason: "source" | "justifiedHere";
      blocks: number;
      alreadyStretched: number;
    }
  /** The template carries text effects that show nothing on `levels` list
   *  levels and `styles` styles, which would have their text drawn as a
   *  picture; the output is written without them, so numbers and text are
   *  text. The template's own findings are in its profile. */
  | { kind: "invisibleEffectsRemoved"; levels: number; styles: number }
  /** How many of the source's comments the output carries, and how many
   *  were anchored where it has no place. */
  | ({ kind: "sourceComments" } & SourceCommentsReport)
  /** Fields of the source the output shows as their text, by kind: a
   *  form field's box or list, a citation's link, an entry of the source's
   *  contents no longer update. */
  | { kind: "fieldsAsText"; fields: { kind: string; count: number }[] }
  /** What the output's headers and footers kept of the source's, and what
   *  had no place there. */
  | ({ kind: "sourceHeaders" } & SourceHeadersReport)
  /** Links of the source to a place in itself or to a part of its own
   *  package that the output shows as plain text: `links` of them. */
  | { kind: "internalLinksAsText"; links: number }
  /** The template's style for a numbered level sets it apart from its
   *  sibling levels (bold, or another size). `blocks` paragraphs of the
   *  role were placed in the sibling's style instead, on their own level of
   *  the list. */
  | {
      kind: "levelStyleEvened";
      role: HouseStyleRole;
      styleId: string;
      insteadStyleId: string;
      blocks: number;
    }
  /** `blocks` lines that head the paragraph after them without being set
   *  as headings (a provision that is only a title, a heading of the source
   *  placed as text) stay on the page of that paragraph. */
  | { kind: "linesKeptWithNext"; blocks: number }
  /** A letter's closing was kept together: `blocks` paragraphs (the end of
   *  the text, the line the letter closes with, the signatory's lines) stay
   *  on one page, so no name stands alone on a last page. */
  | { kind: "closingKeptTogether"; blocks: number }
  /** `blocks` paragraphs whose number is text hang like the paragraphs the
   *  list numbers on their level: the number stands out, the text is
   *  aligned under itself. */
  | { kind: "textLabelsHung"; blocks: number }
  /** `blocks` headings the source breaks behind their number are set on
   *  one line, as the template sets its headings: the line break went with
   *  the typed number. */
  | { kind: "headingBreaksDropped"; blocks: number }
  /** `blocks` lines of the parties (`IČO:`, a tab, the value) got one tab
   *  stop behind the widest label of their block, so the values start at
   *  one position. The text is as it was. */
  | { kind: "partyLinesAligned"; blocks: number }
  /** `blocks` lines without a number that the source sets under the text
   *  of a numbered item stand under that item's text here too, not at the
   *  indent of unnumbered text. */
  | { kind: "continuationsIndented"; blocks: number }
  /** `blocks` lines keep the alignment the source sets them in: short
   *  centred or right-aligned lines in front of the first article, and the
   *  text of table cells. The template's text styles set every line at the
   *  left. */
  | { kind: "alignmentsKept"; blocks: number }
  /** `blocks` cell paragraphs the source sets tight by hand (no space in
   *  front of them, none behind them) stay tight: the rows of a table keep
   *  their height in the template's text style. */
  | { kind: "cellSpacingKept"; blocks: number }
  /** The letterhead the template keeps: `filled` cells took the letter's
   *  own addressee, date or reference; `left` cells still show the
   *  template's sample text, because the letter states nothing for them,
   *  and have to be filled in by hand. */
  | {
      kind: "letterheadFilled";
      filled: ("addressee" | "date" | "reference")[];
      left: ("addressee" | "date" | "reference")[];
    }
  /** Drawn marks of the page the source was laid out on (dots, rules and
   *  lines placed at coordinates of that page) were left out: `marks` of
   *  them, anchored in the paragraph `blockId`. Set anew, the text stands
   *  elsewhere and they would stand over it. A paragraph that held nothing
   *  else is left out with them, and `paragraphOmitted` says so. For a
   *  paragraph without words `nearBlockId` is the next paragraph with
   *  text, to find the place by. */
  | {
      kind: "pageMarksDropped";
      blockId: string;
      marks: number;
      nearBlockId?: string;
      paragraphOmitted?: true;
    }
  /** Such marks next to the words of a signature were kept, `marks` of
   *  them in the paragraph `blockId`: one of them may be the line to sign
   *  on. They may stand in the wrong place. */
  | { kind: "pageMarksKept"; blockId: string; marks: number }
  /** The fields of the header the template keeps (a memo's `To:`,
   *  `From:`): each of `filled` took the value of the document's own line
   *  for that field, which lost its own name of the field (`from`, as
   *  typed) for the template's (`to`): `Re` became `Subject`. A field in
   *  `left` has no such line in the document; its cell is as the template
   *  has it, to be filled in by hand. */
  | {
      kind: "headerFieldsFilled";
      filled: { field: HeadField; from: string; to: string }[];
      left: HeadField[];
    }
  /** `blocks` paragraphs whose number the source types with a blank
   *  between its parts (`1. 1.`) are numbered by the list, which prints the
   *  number closed up (`1.1.`). */
  | { kind: "numberPartsClosed"; blocks: number }
  /** The template is in other languages (`template`) than the document
   *  (`document`). The document's own numbers and words stay; `labelLevels`
   *  levels of the template's own scheme print their label word in the
   *  document's language. What the template itself prints (a footer) is
   *  the template's. */
  | {
      kind: "templateLanguageDiffers";
      document: string;
      template: string[];
      labelLevels: number;
    }
  | {
      kind: "templateBlocksKept";
      region: "keepBefore" | "contents";
      blockIds: string[];
    }
  /** The template's table of contents was left out: its field collects
   *  its entries from styles none of the document's headings is placed
   *  in, so it would fill empty. */
  | { kind: "contentsNotKept"; reason: "noHeadingCollected" };

/** What was done and what a person should look at. Ids, enums and counts:
 *  the wording is the caller's, in the reader's language. */
export type FormattingNote = {
  mode: NumberingMode;
  counts: {
    placed: number;
    omitted: number;
    numbered: number;
    /** Paragraphs whose automatic label is written as text. */
    labelsConvertedToText: number;
    /** Paragraphs told to start a page, for a page the source started by a
     *  break that is not placed. */
    pageStarts: number;
    /** Sections of the source that stay sections, for a page other than
     *  the first section's. */
    sectionsKept: number;
    numberingPatches: number;
    referencesLinked: number;
    referencesUnlinked: number;
    referencesHighlighted: number;
  };
  items: FormattingNoteItem[];
};

/** What an earlier attempt showed the engine will not take; the plan is
 *  rebuilt without it. */
type PlanExclusions = {
  /** Blocks that keep their label as text and join no list. */
  numbering: ReadonlySet<string>;
  /** Blocks whose references and highlights are left out. */
  marks: ReadonlySet<string>;
  /** Blocks no reference may point to. */
  targets: ReadonlySet<string>;
  /** Headings that are not joined with their title paragraph. */
  merges: ReadonlySet<string>;
};

export const NO_EXCLUSIONS: PlanExclusions = {
  numbering: new Set(),
  marks: new Set(),
  targets: new Set(),
  merges: new Set(),
};

/** A table whose cells the plan places as they are. */
const NO_NESTED: readonly TemplatePlanNestedParagraph[] = [];
const NO_SECTIONS: readonly DocxSection[] = [];
const NO_HEALTH: readonly TemplateHealthFinding[] = [];

const CLAUSE_ROLES = ["clause1", "clause2", "clause3"] as const;
/** A table the engine reports no cells for. */
const NO_CELLS: Readonly<NonNullable<DocxBlock["cells"]>> = [];
/** Numbered provisions below an article: clauses and their items. */
const PROVISION_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  ...CLAUSE_ROLES,
  "letter",
  "roman",
]);

/** Where a role without a style of its own lands, nearest first. */
const STYLE_FALLBACK = {
  title: ["body"],
  party: ["body"],
  recital: ["body"],
  articleHeading: ["title", "body"],
  clause1: ["continuation", "body"],
  clause2: ["clause1", "continuation", "body"],
  clause3: ["clause2", "clause1", "continuation", "body"],
  letter: ["continuation", "body"],
  roman: ["letter", "continuation", "body"],
  bullet: ["continuation", "body"],
  continuation: ["body"],
  signature: ["body"],
  annexList: ["body"],
  annexHeading: ["title", "body"],
  // A template without a style for headings that carry no number sets them
  // as text, kept with what they head.
  heading: ["continuation", "body"],
  body: [],
} as const satisfies Record<HouseStyleRole, readonly HouseStyleRole[]>;

/** Roles whose numbered style is for numbered paragraphs only: a recital
 *  without a letter is body text, not an empty list item. */
const NUMBERED_ONLY: ReadonlySet<HouseStyleRole> = new Set(["recital"]);

const isHouseStyleRole = (value: string): value is HouseStyleRole =>
  HOUSE_STYLE_ROLES.some((role) => role === value);

type BuildOptions = {
  manifest: DocxBlockManifest;
  profile: TemplateProfile;
  references: readonly DetectedReference[];
  roles: readonly RoleProposal[];
  mode: NumberingMode;
  /** Pass the index when the caller already built one from this manifest. */
  index?: LabelIndex;
  /** Accepted answers to the open decisions, by item id. */
  decisions?: ReadonlyMap<string, string>;
  /** The role questions that were asked; one left without an answer is
   *  noted where its answer would change the paragraph's style. */
  roleItems?: readonly Extract<AmbiguityItem, { kind: "blockRole" }>[];
  suspicions?: readonly ReferenceSuspicion[];
  exclusions?: PlanExclusions;
  /** The highlight colours the source's own text carries. */
  sourceHighlightColors: readonly string[];
  /** Whether the caller chose the view of the source's tracked changes;
   *  the note says when nobody did. */
  trackedChangesStated?: boolean;
  /** The source read with its tracked changes rejected, for a manifest
   *  that keeps them: it tells the targets whose number depends on the
   *  view. Without it no citation of such a manifest becomes a field
   *  whose target a kept change could renumber. */
  rejectedView?: DocxBlockManifest | undefined;
  /** The languages of the document and of the template, when the caller
   *  knows them. */
  languages?: PlanLanguages;
};

/** A placed paragraph that would not show the label the source shows. */
export type PlannedLabelIssue = {
  blockId: string;
  /** `lost`: it would show none. `differs`: its list would print another. */
  kind: "lost" | "differs";
};

type BuiltPlan = {
  plan: TemplatePlan;
  note: FormattingNote;
  /** Empty for a plan that keeps every label; a plan with an entry here is
   *  not to be applied. */
  labelsNotKept: PlannedLabelIssue[];
};

/** What every step of one build reads. */
type Context = {
  /** The paragraphs written without their marks of the source's page. */
  pageMarks: ReadonlySet<string>;
  blocks: readonly DocxBlock[];
  blockById: ReadonlyMap<string, DocxBlock>;
  /** For a manifest that keeps its tracked changes: the number each
   *  paragraph shows with them rejected, by block id; a paragraph that is
   *  not there then has none. Null for any other manifest. */
  rejectedNumbers: ReadonlyMap<string, string> | null;
  /** The table a cell paragraph sits in. */
  tableOf: ReadonlyMap<string, string>;
  /** The source's list definitions the output keeps as the source's own
   *  lists, once the paragraphs are numbered. */
  sourceLists: ReadonlySet<number>;
  /** By source list definition and level: the template level the paragraph
   *  placed last at that level is numbered on, as placed. */
  sourceLevels: Map<number, Map<number, ProfileListLevel | null>>;
  /** The levels the paragraphs of each source level ended up on in an
   *  earlier build, spare levels included, and the paragraphs that read
   *  them in place of `sourceLevels`. */
  levelHints: {
    levels: ReadonlyMap<number, ReadonlyMap<number, ProfileListLevel>>;
    blockIds: ReadonlySet<string>;
  } | null;
  topLevel: readonly DocxBlock[];
  /** The source's sections; empty when the manifest does not report them. */
  sections: readonly DocxSection[];
  /** The sections of the source that stay sections: their last paragraph
   *  and what the plan says of each, and the one the body ends with. */
  keptSections: KeptSections;
  index: LabelIndex;
  profile: TemplateProfile;
  mode: NumberingMode;
  exclusions: PlanExclusions;
  decisions: ReadonlyMap<string, string>;
  proposalById: ReadonlyMap<string, RoleProposal>;
  outline: OutlineLevels;
  /** The profile and its outline as they hold under an annex heading,
   *  when the template has an outline of its own for annexes. */
  annex: { profile: TemplateProfile; outline: OutlineLevels } | null;
  /** Blocks placed under a role the template has no style for. */
  stylelessRoles: Map<HouseStyleRole, number>;
  items: FormattingNoteItem[];
  /** What goes into the template's letterhead; null without one or
   *  without a letter. */
  headerFill: HeaderFill | null;
};

type KeptSections = {
  ends: ReadonlyMap<string, TemplatePlanSection>;
  last: TemplatePlanSection | undefined;
  /** The width each table set on a turned page is laid out at: the text
   *  of that page across. */
  tableWidths?: ReadonlyMap<string, number>;
};

const NO_KEPT_SECTIONS: KeptSections = { ends: new Map(), last: undefined };

/** Every paragraph inside a table, cells of nested tables included. */
const insideOf = (
  table: DocxBlock,
  blockById: ReadonlyMap<string, DocxBlock>,
): DocxBlock[] =>
  table.cells === undefined
    ? []
    : table.cells
        .flatMap(({ blockIds }) => blockIds)
        .flatMap((id) => {
          const inner = blockById.get(id);
          return inner === undefined
            ? []
            : [inner, ...insideOf(inner, blockById)];
        });

/**
 * The style a level the template sets apart from its siblings is placed
 * in: the sibling's, unless the profile keeps the template's looks.
 */
const evenedStyle = (
  { profile }: Context,
  role: HouseStyleRole,
  own: ProfileRoleTarget,
): ProfileRoleTarget => {
  if (profile.levelLooks === "asTemplate") {
    return own;
  }
  const finding = (profile.health ?? NO_HEALTH).find(
    (candidate) =>
      candidate.kind === "levelSetApart" &&
      candidate.role === role &&
      candidate.styleId === own.styleId,
  );
  if (finding?.kind !== "levelSetApart") {
    return own;
  }
  const sibling = LEVEL_ROLES.map((level) => profile.roles[level]).find(
    (target) => target?.styleId === finding.insteadStyleId,
  );
  return {
    ...own,
    styleId: finding.insteadStyleId,
    alignment: sibling?.alignment ?? own.alignment,
  };
};

const NO_ANNEX_ROLES: AnnexRoles = {};
/** The roles an outline fills: a heading and what is counted under it. */
const OUTLINE_ROLES = [
  "articleHeading",
  ...CLAUSE_ROLES,
  "letter",
  "roman",
] as const satisfies readonly HouseStyleRole[];

const outlineOf = ({ roles }: TemplateProfile): OutlineLevels => ({
  article: roles.articleHeading?.numbering ?? null,
  clauses: CLAUSE_ROLES.map((role) => roles[role]?.numbering ?? null),
});

/**
 * The profile as it holds under an annex heading: the roles of the
 * template's outline for annexes stand in for the main outline's, level by
 * level. Null when the template has no such outline.
 */
const annexOf = (profile: TemplateProfile): Context["annex"] => {
  const { annexRoles, roles } = profile;
  // A clause counts under its heading only in the heading's list: an
  // outline for annexes that lacks a level the main outline numbers would
  // leave that level in the main list, under a heading of the other. Such
  // an outline is not used.
  if (
    annexRoles === undefined ||
    OUTLINE_ROLES.some(
      (role) =>
        (roles[role]?.numbering ?? null) !== null &&
        annexRoles[role] === undefined,
    )
  ) {
    return null;
  }
  const under: TemplateProfile = {
    ...profile,
    roles: { ...roles, ...annexRoles },
  };
  return { profile: under, outline: outlineOf(under) };
};

/**
 * The profile and outline a labelled paragraph is set by. What stands
 * under an annex heading is set as the template sets the provisions of its
 * annexes, where it has a list of their own for them.
 */
const settingOf = (
  context: Context,
  block: DocxBlock,
  entry: LabelEntry | null,
): { profile: TemplateProfile; outline: OutlineLevels } => {
  // A line without a label (a heading's title in a paragraph of its own)
  // is under the annex its place in the document says.
  const annexBlockId =
    entry === null
      ? context.index.contextByBlockId.get(block.id)?.annexBlockId
      : entry.annexBlockId;
  return context.annex !== null && (annexBlockId ?? null) !== null
    ? context.annex
    : context;
};

const styleTarget = (
  context: Context,
  role: HouseStyleRole,
  profile: TemplateProfile = context.profile,
): ProfileRoleTarget | null => {
  const { stylelessRoles } = context;
  const own = profile.roles[role];
  if (own !== null) {
    return evenedStyle(context, role, own);
  }
  stylelessRoles.set(role, (stylelessRoles.get(role) ?? 0) + 1);
  for (const fallback of STYLE_FALLBACK[role]) {
    const target = profile.roles[fallback];
    if (target !== null) {
      return evenedStyle(context, fallback, target);
    }
  }
  return null;
};

/**
 * Notes each paragraph placed outside a table whose role the rules were
 * unsure of and no answer decided, when its next likeliest reading would
 * set it in another style: what a person should look at. Two readings that
 * share a style look the same and are not noted.
 */
/** A reading the rules give less than even odds is noted when nobody
 *  answers it; likelier ones are asked about but not noted. */
const ROLE_NOTE_BELOW = 0.5;

type RoleUncertainItem = Extract<FormattingNoteItem, { kind: "roleUncertain" }>;

/** Whether a paragraph carries the same doubt as the item before it. */
const continuesRun = (
  run: RoleUncertainItem | null,
  next: Pick<
    RoleUncertainItem,
    "role" | "alternative" | "styleId" | "alternativeStyleId"
  >,
): run is RoleUncertainItem =>
  run !== null &&
  run.role === next.role &&
  run.alternative === next.alternative &&
  run.styleId === next.styleId &&
  run.alternativeStyleId === next.alternativeStyleId;

const noteUncertainRoles = (
  context: Context,
  placements: readonly Placement[],
  roleItems: readonly Extract<AmbiguityItem, { kind: "blockRole" }>[] = [],
): void => {
  const open = new Map(
    roleItems
      .filter(
        ({ id, options }) =>
          !context.decisions.has(id) &&
          (options[0]?.confidence ?? 0) < ROLE_NOTE_BELOW,
      )
      .map((item) => [item.blockId, item]),
  );
  // Paragraphs in a row with the same doubt are one item.
  let run: RoleUncertainItem | null = null;
  for (const { block, role, styleId } of placements) {
    const item = open.get(block.id);
    const alternative = item?.options.find(
      (option) => option.role !== role,
    )?.role;
    const alternativeStyleId =
      alternative === undefined || context.tableOf.has(block.id)
        ? null
        : styleIdAs(context, block, alternative);
    if (
      alternative === undefined ||
      alternativeStyleId === null ||
      alternativeStyleId === styleId
    ) {
      run = null;
      continue;
    }
    if (continuesRun(run, { role, alternative, styleId, alternativeStyleId })) {
      run.lastBlockId = block.id;
      run.blocks += 1;
      continue;
    }
    run = {
      kind: "roleUncertain",
      blockId: block.id,
      lastBlockId: block.id,
      blocks: 1,
      role,
      styleId,
      alternative,
      alternativeStyleId,
    };
    context.items.push(run);
  }
};

/**
 * The level a role without one of its own stands beside: the level of the
 * role whose style it borrows. A bullet borrows the style of unnumbered
 * text, which has no level; it hangs where the template's lettered items
 * do, from the start of the text they belong to.
 */
const borrowedLevelOf = (
  profile: TemplateProfile,
  target: ProfileRoleTarget | null,
  bulleted: boolean,
): ProfileListLevel | null =>
  target?.numbering ??
  (bulleted ? (profile.roles.letter?.numbering ?? null) : null);

/**
 * Whether a paragraph numbered like an article is running text and no
 * heading: clause `1.` of an agreement without headings, a numbered
 * paragraph of a schedule. A heading whose title stands in the next
 * paragraph is one.
 */
const runsOn = (block: DocxBlock, entry: LabelEntry | null): boolean =>
  entry?.titleBlockId === null &&
  isRunningText(block.text.slice(entry.manualLength));

/** What a level must print for a bullet to keep its mark: the mark, and
 *  the text face it is a character of. */
const bulletPatternOf = (
  { numbering }: DocxBlock,
  mark: string,
): NonNullable<Placement["pattern"]> => {
  const font = numbering?.bulletFont;
  return font === undefined
    ? { numFmt: "bullet", lvlText: mark }
    : { numFmt: "bullet", lvlText: mark, font };
};

/** One paragraph's style and what it asks of the numbering. */
/**
 * The level a paragraph of `role` counts on and the style it is set in, by
 * `profile`.
 */
const targetsOf = (
  context: Context,
  profile: TemplateProfile,
  {
    block,
    role,
    entry,
  }: { block: DocxBlock; role: HouseStyleRole; entry: LabelEntry | null },
): { ownLevel: ProfileListLevel | null; target: ProfileRoleTarget | null } => {
  // A party's line that carries a number is its heading line: the template
  // may have a numbered style for it beside the one for a party's details.
  const head =
    role === "party" && entry !== null ? (profile.partyHead ?? null) : null;
  const ownLevel = (head ?? profile.roles[role])?.numbering ?? null;
  // Running text numbered like an article keeps the article's level, and
  // with it its number, and reads as the clause it is.
  const styleRole =
    role === "articleHeading" && runsOn(block, entry) ? "clause1" : role;
  const unnumbered =
    entry === null && ownLevel !== null && NUMBERED_ONLY.has(role);
  return {
    ownLevel,
    target:
      head ?? styleTarget(context, unnumbered ? "body" : styleRole, profile),
  };
};

/**
 * A clause's pattern that prints its article's counter in arabic numerals
 * where the source's level does so (legal numbering: `1.1` under article
 * `I.`): the level the clause is counted on does the same.
 */
const legalOf = (
  pattern: LabelPattern | null,
  entry: LabelEntry,
  block: DocxBlock,
  { blockById }: Context,
): LabelPattern | null => {
  // Only where it shows: under an article that prints a numeral of its own
  // (`I.`); under `1.` the level reads the same either way.
  const article =
    entry.articleBlockId === null
      ? undefined
      : blockById.get(entry.articleBlockId);
  const romanArticle = !/\d/u.test(article?.label ?? "1");
  return pattern !== null &&
    entry.origin === "auto" &&
    block.numbering?.legal === true &&
    pattern.numFmt === "decimal" &&
    romanArticle
    ? { ...pattern, legal: true }
    : pattern;
};

/**
 * The pattern of an automatic label whose level's text prints the counters
 * of the levels above its own (`%1. %2) %4)` printing `I. 1) a)`): each of
 * those counters is the one of the template level the paragraph above at
 * that source level is placed on, and its own counter is the level it is
 * counted on. Null when one of them is placed on no level or on another
 * list than the paragraph's own level.
 */
const levelTextPatternOf = (
  { sourceLevels, levelHints }: Context,
  block: DocxBlock,
  ownLevel: ProfileListLevel | null,
): LabelPattern | null => {
  const numbering = block.numbering;
  const lvlText = numbering?.lvlText;
  const numFmt = numbering?.numFmt;
  if (
    numbering === null ||
    lvlText === undefined ||
    numFmt === undefined ||
    (ownLevel === null && levelHints?.blockIds.has(block.id) !== true) ||
    lvlText.includes(OWN_COUNTER)
  ) {
    return null;
  }
  const hints = levelHints?.blockIds.has(block.id) === true ? levelHints : null;
  const above =
    hints === null
      ? sourceLevels.get(numbering.abstractNumId)
      : hints.levels.get(numbering.abstractNumId);
  // With the settled levels of an earlier build, a paragraph without a
  // level of its own counts on a spare level of its parents' list.
  let list = ownLevel?.abstractNumId ?? null;
  let text = "";
  let copied = 0;
  for (const match of lvlText.matchAll(/%(\d)/gu)) {
    text += lvlText.slice(copied, match.index);
    copied = match.index + match[0].length;
    const sourceIlvl = levelOfPlaceholder(match[1]);
    if (sourceIlvl === numbering.ilvl) {
      text += OWN_COUNTER;
      continue;
    }
    const level = above?.get(sourceIlvl) ?? null;
    list ??= level?.abstractNumId ?? null;
    if (level === null || level.abstractNumId !== list) {
      return null;
    }
    text += `%${String(level.ilvl + 1)}`;
  }
  text += lvlText.slice(copied);
  if (!text.includes(OWN_COUNTER)) {
    return null;
  }
  return {
    numFmt,
    lvlText: text,
    ...(numbering.legal === true ? { legal: true } : {}),
  };
};

/** A level text with its counters left out: the words and marks it prints. */
const wordsOf = ({ lvlText }: LabelPattern): string =>
  lvlText.replaceAll(/%\d/gu, "").replaceAll(OWN_COUNTER, "");

/**
 * The pattern read off the label, unless the level's text says the same
 * words over the counters of other levels than the reader assumed (a
 * clause `I.1.` whose `I.` heads a part on a level of its own): the paragraph
 * above names the level it is placed on.
 */
const chosenPattern = (
  read: LabelPattern | null,
  stated: LabelPattern | null,
): LabelPattern | null => {
  if (read === null || stated === null) {
    return read ?? stated;
  }
  return read.numFmt === stated.numFmt &&
    read.lvlText !== stated.lvlText &&
    wordsOf(read) === wordsOf(stated)
    ? stated
    : read;
};

/**
 * Numbers an automatic label the index does not read (a second run of
 * `1.`, `2.` in notes behind the text) where the paragraphs at its level of
 * its list sit on a level of the template: on that level, through its
 * level's text.
 */
const countWithSiblings = (
  context: Context,
  placement: Placement,
  mark: string,
): void => {
  const { numbering } = placement.block;
  const level =
    numbering === null
      ? null
      : (context.sourceLevels
          .get(numbering.abstractNumId)
          ?.get(numbering.ilvl) ?? null);
  const pattern = levelTextPatternOf(context, placement.block, level);
  const ordinal =
    pattern === null ? null : labelOrdinalOf(mark, pattern.numFmt);
  if (level === null || pattern === null || ordinal === null || mark === "") {
    return;
  }
  placement.level = level;
  placement.pattern = pattern;
  placement.ordinal = ordinal;
  placement.sourceLabel = mark;
  placement.numbered = true;
};

const placementOf = (
  context: Context,
  block: DocxBlock,
  role: HouseStyleRole,
): Placement => {
  const placement = placementAt(context, block, role);
  const numbering = block.numbering;
  if (numbering !== null && (block.label ?? "").trim() !== "") {
    const levels =
      context.sourceLevels.get(numbering.abstractNumId) ??
      new Map<number, ProfileListLevel | null>();
    levels.set(numbering.ilvl, placement.numbered ? placement.level : null);
    context.sourceLevels.set(numbering.abstractNumId, levels);
  }
  return placement;
};

/**
 * The style `block` would get as `role`, set as a placement sets it. A
 * reading not taken leaves the count of roles without a style alone.
 */
const styleIdAs = (
  context: Context,
  block: DocxBlock,
  role: HouseStyleRole,
): string | null => {
  const entry = context.index.entryByBlockId.get(block.id) ?? null;
  const { profile } = settingOf(context, block, entry);
  const { target } = targetsOf(
    { ...context, stylelessRoles: new Map() },
    profile,
    { block, role, entry },
  );
  return target?.styleId ?? null;
};

const placementAt = (
  context: Context,
  block: DocxBlock,
  role: HouseStyleRole,
): Placement => {
  const { index, exclusions } = context;
  const entry = index.entryByBlockId.get(block.id) ?? null;
  const { profile, outline } = settingOf(context, block, entry);
  const { ownLevel, target } = targetsOf(context, profile, {
    block,
    role,
    entry,
  });
  const mark = (block.label ?? "").trim();
  const bulleted = entry === null && isBulleted(block);
  const placement: Placement = {
    block,
    role,
    entry,
    styleId: target?.styleId ?? null,
    level: entry === null && !bulleted ? null : ownLevel,
    borrowedLevel:
      ownLevel === null ? borrowedLevelOf(profile, target, bulleted) : null,
    sourceLabel: null,
    pattern: null,
    ordinal: null,
    numbered: false,
    restartFrom: null,
    group: null,
    counters: [],
    keptReason: null,
    sourceList: null,
  };
  if (exclusions.numbering.has(block.id)) {
    placement.keptReason =
      entry !== null || printedLabel(block) !== null ? "excluded" : null;
    return placement;
  }
  if (entry === null) {
    // A bulleted paragraph keeps its mark: on the template's bullet level,
    // or on a spare one.
    if (bulleted) {
      placement.sourceLabel = mark;
      placement.pattern = bulletPatternOf(block, mark);
      placement.numbered = true;
    } else {
      countWithSiblings(context, placement, mark);
    }
    return placement;
  }
  const lead = block.text.length - block.text.trimStart().length;
  // A number a field in the text counts goes with the text: the paragraph
  // keeps its name and the field, and joins no list.
  if (entry.origin === "field") {
    placement.sourceLabel = block.text.slice(lead, entry.manualLength).trim();
    placement.level = null;
    placement.keptReason = "noListLevel";
    return placement;
  }
  const sourceLabel =
    entry.origin === "auto"
      ? mark
      : block.text.slice(lead, lead + entry.shape.length);
  placement.sourceLabel = sourceLabel;
  const typedKept = typedLabelKept(block, entry, sourceLabel);
  if (typedKept !== null) {
    placement.keptReason = typedKept;
    return placement;
  }
  // An automatic label the reader cannot restate (`I. 1) a)`) is printed
  // by its level's text: read through it, the counters above its own are
  // those of the levels the paragraphs above it are placed on.
  placement.pattern = chosenPattern(
    legalOf(patternOf(entry, sourceLabel, outline), entry, block, context),
    entry.origin === "auto"
      ? levelTextPatternOf(context, block, ownLevel)
      : null,
  );
  // A pattern that names the paragraph's own level as one above it (a
  // clause deeper than the template's levels, under a parent on that
  // level) needs a level of its own: a spare one, at its role's indent.
  if (
    placement.level !== null &&
    placement.pattern?.lvlText.includes(
      `%${String(placement.level.ilvl + 1)}`,
    ) === true
  ) {
    placement.borrowedLevel = placement.level;
    placement.level = null;
  }
  placement.ordinal =
    placement.pattern === null
      ? null
      : ordinalOf(entry, placement.pattern.numFmt);
  // A typed label of a role the template numbers no level for (an annex
  // heading) would take a spare level only to be cited by fields. Where a
  // field could not show its bare number, the label stays typed text.
  if (
    ownLevel === null &&
    entry.origin === "manual" &&
    placement.pattern !== null &&
    !showsBareNumber(placement.pattern.lvlText)
  ) {
    placement.keptReason = "noListLevel";
    return placement;
  }
  placement.numbered = true;
  return placement;
};

type Placed = {
  placements: Placement[];
  placementById: Map<string, Placement>;
  /** A split heading's title paragraph, by the heading it joins. */
  titleOf: Map<string, DocxBlock>;
  /** The heading a joined title paragraph ends up in. */
  mergedInto: Map<string, string>;
  omitted: Map<string, "empty" | "sourceToc" | "pageArtifact">;
  /** Placed paragraphs that start a page. */
  pageStarts: Set<string>;
  /** Placed paragraphs that stay on the page of the one after them. */
  keptWithNext: Set<string>;
  /** The paragraphs of a letter's closing that stay with the next one. */
  closingLines: Set<string>;
  /** The tab stops placed paragraphs get of their own. */
  tabStops: Map<string, TemplatePlanTabStop[]>;
  /** Paragraphs whose tab stops are theirs only: their style's others are
   *  cleared. */
  tabStopsOnly: Set<string>;
  /** The indent of a paragraph set under an item: where its lines start,
   *  and how far a mark of its own hangs in front of them. */
  itemIndents: Map<string, TemplatePlanIndent>;
  /** The alignment placed paragraphs keep from the source. */
  alignments: Map<string, TemplatePlanAlignment>;
  /** The indent of a numbered item the template's levels would set left
   *  of the item it belongs to. */
  nestedIndents: Map<string, TemplatePlanIndent>;
  /** The outline level (0 for level 1) of a paragraph the source's own
   *  contents list and the template's contents would not. */
  outlineLevels: Map<string, number>;
};

const roleOf = (
  { decisions, proposalById }: Context,
  block: DocxBlock,
): HouseStyleRole | null => {
  const decided = decisions.get(roleItemId(block.id));
  if (decided !== undefined && isHouseStyleRole(decided)) {
    return decided;
  }
  return proposalById.get(block.id)?.role ?? null;
};

/**
 * The blank paragraphs that stay: the first one after a table that only
 * blank paragraphs (or ones holding only marks of the source's page) part
 * from the next table or from the document's end.
 * Two tables with nothing between them are one table to a word processor,
 * and a document's last block has to be a paragraph.
 */
const tableSeparators = (
  context: Context,
  pageHolders: ReadonlySet<string>,
): Set<string> => {
  const { topLevel, index } = context;
  const separators = new Set<string>();
  /** Whether only blank paragraphs came since the last table. */
  let afterTable = false;
  let firstBlank: string | null = null;
  /** A blank paragraph of the gap stays anyway, to start the page: it
   *  parts the tables, and one kept paragraph per gap is enough. */
  let held = false;
  const keep = () => {
    if (afterTable && firstBlank !== null && !held) {
      separators.add(firstBlank);
    }
  };
  for (const block of topLevel) {
    if (block.kind === "table") {
      keep();
      afterTable = true;
      firstBlank = null;
      held = false;
      continue;
    }
    if (!afterTable || index.contentsBlockIds.has(block.id)) {
      continue;
    }
    // A paragraph that holds only marks of the source's page parts two
    // tables as a blank one does; it stays, without its marks.
    if (
      (roleOf(context, block) === null && isBlankParagraph(block)) ||
      holdsOnlyPageMarks(block)
    ) {
      firstBlank ??= block.id;
      held ||= pageHolders.has(block.id);
      continue;
    }
    afterTable = false;
  }
  keep();
  return separators;
};

const NEW_PAGE_STARTS: ReadonlySet<DocxSection["start"]> = new Set([
  "nextPage",
  "evenPage",
  "oddPage",
]);

/** The section that begins after `block`, when `block` ends one. */
const sectionAfter = (
  { sections }: Context,
  block: DocxBlock,
): DocxSection | undefined =>
  block.endsSection === true
    ? sections.find(({ index }) => index === block.sectionIndex + 1)
    : undefined;

/** Whether the block after `block` opens a section on a new page that
 *  nothing else starts: a section that stays a section starts its own. */
const endsPage = (context: Context, block: DocxBlock): boolean => {
  const next = sectionAfter(context, block);
  return (
    next !== undefined &&
    NEW_PAGE_STARTS.has(next.start) &&
    !context.keptSections.ends.has(block.id)
  );
};

/** Whether a paragraph that is left out starts a page by what it holds. */
const breaksPage = ({ pageBreaks = 0, pageBreakBefore }: DocxBlock): boolean =>
  pageBreaks > 0 || pageBreakBefore === true;

/**
 * The blank paragraphs that stay because the source starts a page in front
 * of a table: a table cannot be told to start one, so the last blank
 * paragraph in front of it stays and starts the page, by the break it holds
 * or by being told to.
 */
const pageHoldersBeforeTables = (context: Context): Set<string> => {
  const { topLevel, index } = context;
  const holders = new Set<string>();
  let pending = false;
  let placedAny = false;
  let lastBlank: string | null = null;
  for (const block of topLevel) {
    if (block.kind === "table") {
      if (pending && placedAny && lastBlank !== null) {
        holders.add(lastBlank);
      }
      pending = false;
      placedAny = true;
      lastBlank = null;
    } else if (index.contentsBlockIds.has(block.id)) {
      pending ||= breaksPage(block);
    } else if (roleOf(context, block) === null && isBlankParagraph(block)) {
      pending ||= breaksPage(block);
      lastBlank = block.id;
    } else {
      pending = false;
      placedAny = true;
      lastBlank = null;
    }
    pending ||= endsPage(context, block);
  }
  return holders;
};

/**
 * The blank paragraph that stays because the source starts a page in front
 * of its own table of contents and the plan keeps the template's in its
 * place: kept template blocks cannot be told to start a page, so the last
 * blank paragraph in front of the source's contents stays and starts it.
 * Null when the template keeps no contents, the source has none, or no page
 * starts in front of them.
 */
const pageHolderBeforeContents = (context: Context): string | null => {
  const { topLevel, index, profile } = context;
  if (profile.regions.contents.length === 0) {
    return null;
  }
  let pending = false;
  let placedAny = false;
  let lastBlank: string | null = null;
  for (const block of topLevel) {
    if (index.contentsBlockIds.has(block.id)) {
      // The contents' first line may start the page itself.
      return (pending || block.pageBreakBefore === true) && placedAny
        ? lastBlank
        : null;
    }
    if (
      block.kind === "paragraph" &&
      roleOf(context, block) === null &&
      isBlankParagraph(block)
    ) {
      pending ||= breaksPage(block);
      lastBlank = block.id;
    } else {
      pending = false;
      placedAny = true;
      lastBlank = null;
    }
    pending ||= endsPage(context, block);
  }
  return null;
};

/**
 * The blocks in front of which the source starts a page, by its facts
 * alone and before anything is placed: a page break in a blank paragraph
 * or in a line of the source's contents passes to the block after it, as
 * does a section that ends on a new page.
 */
const pageStartsInSource = (context: Context): Set<string> => {
  const starts = new Set<string>();
  let pending = false;
  for (const block of context.topLevel) {
    const passesOn =
      block.kind === "paragraph" &&
      (isBlankParagraph(block) || context.index.contentsBlockIds.has(block.id));
    if (passesOn) {
      pending ||= breaksPage(block);
    } else {
      if (pending || block.pageBreakBefore === true) {
        starts.add(block.id);
      }
      pending = false;
    }
    const next = sectionAfter(context, block);
    pending ||= next !== undefined && NEW_PAGE_STARTS.has(next.start);
  }
  return starts;
};

/** Whether a section's page is another than the document's first has. */
const pageDiffersFrom = (
  base: DocxSection | undefined,
  { orientation, size }: DocxSection,
): boolean =>
  base !== undefined &&
  (base.orientation !== orientation ||
    base.size.width !== size.width ||
    base.size.height !== size.height);

/** The page of a section for a plan, when it is another than the first
 *  section's: `undefined` when it is the same, null when the section does
 *  not state the size of its page. */
const plannedPage = (
  base: DocxSection | undefined,
  section: DocxSection,
): TemplatePlanSection["page"] | null => {
  if (!pageDiffersFrom(base, section)) {
    return undefined;
  }
  const { width, height } = section.size;
  if (width === null || height === null) {
    return null;
  }
  const { top, right, bottom, left } = section.margins;
  return {
    orientation: section.orientation,
    width,
    height,
    ...(top === null || right === null || bottom === null || left === null
      ? {}
      : { margins: { top, right, bottom, left } }),
  };
};

/** A section of a plan: the page when it is another, and an even or odd
 *  start, which the default does not give. */
const plannedSection = (
  page: TemplatePlanSection["page"],
  start: DocxSection["start"] | undefined,
): TemplatePlanSection => ({
  ...(page === undefined ? {} : { page }),
  ...(start === "evenPage" || start === "oddPage" ? { start } : {}),
});

/**
 * The sections of the source that stay sections in the output: those whose
 * page is another than the first section's (a landscape annex), and their
 * neighbours, which have to end where such a page begins. Every other
 * section end becomes a page start, or nothing, so a section of the output
 * can span several of the source: it begins as the first of them does. A
 * section ends with the paragraph that ended it in the source; when one of
 * those cannot carry it (it is a line of the source's contents, or joins
 * its heading), no section is kept and the note lists what was lost.
 */
/** Roles that open the body of a document, behind its front matter. */
const BODY_OPENING_ROLES: ReadonlySet<string> = new Set([
  "articleHeading",
  "recital",
  "heading",
  ...CLAUSE_ROLES,
]);

const sectionsToKeep = (context: Context): KeptSections => {
  const { sections, topLevel, index, proposalById } = context;
  const base = sections.at(0);
  const differs = sections.map((section) => pageDiffersFrom(base, section));
  // A section that begins on a new page with a header or footer of its own
  // (an annex's header, a signature page's footer) stays one too: that
  // content has a place only in a section. The section before it ends.
  // Not in the front matter: the template's own contents and cover come
  // in front of the first article, and a section ended there would leave
  // them where the source's section began.
  const bodyOpens = topLevel.findIndex((block) =>
    BODY_OPENING_ROLES.has(proposalById.get(block.id)?.role ?? "other"),
  );
  const ownHeaders = sections.map((section, position) => {
    const ending = topLevel.findIndex(
      (block) =>
        block.kind === "paragraph" &&
        block.endsSection === true &&
        block.sectionIndex === position - 1,
    );
    return (
      position > 0 &&
      section.ownHeaders === true &&
      NEW_PAGE_STARTS.has(section.start) &&
      bodyOpens !== -1 &&
      ending > bodyOpens
    );
  });
  if (!differs.includes(true) && !ownHeaders.includes(true)) {
    return NO_KEPT_SECTIONS;
  }
  const ends = new Map<string, TemplatePlanSection>();
  /** The source section the output section in progress began with. */
  let opened = base;
  for (const [position, section] of sections.entries()) {
    const page = plannedPage(base, section);
    if (page === null) {
      return NO_KEPT_SECTIONS;
    }
    if (position === sections.length - 1) {
      const last = plannedSection(page, opened?.start);
      return { ends, last: Object.keys(last).length === 0 ? undefined : last };
    }
    if (!(
      differs[position] === true ||
      differs[position + 1] === true ||
      ownHeaders[position + 1] === true
    )) {
      continue;
    }
    const carrier = topLevel.find(
      (block) =>
        block.kind === "paragraph" &&
        block.endsSection === true &&
        block.sectionIndex === section.index,
    );
    if (
      carrier === undefined ||
      index.contentsBlockIds.has(carrier.id) ||
      (proposalById.get(carrier.id)?.mergedIntoBlockId ?? null) !== null
    ) {
      return NO_KEPT_SECTIONS;
    }
    // The document's first section begins the document, whatever it says.
    ends.set(
      carrier.id,
      plannedSection(page, ends.size === 0 ? undefined : opened?.start),
    );
    opened = sections[position + 1];
  }
  return NO_KEPT_SECTIONS;
};

/** The short lines above a turned table that go onto its pages: a
 *  caption, a heading; not a sentence of the text above. */
const LEAD_LINES = 3;
const LEAD_MAX = 100;
/** What ends a sentence, and what may close one behind it. */
const SENTENCE_STOPS: ReadonlySet<string> = new Set([".", ";", "!", "?"]);
const SENTENCE_CLOSERS: ReadonlySet<string> = new Set([
  '"',
  "\u201D",
  "\u2019",
  ")",
]);

/** Whether a line ends as a sentence does, closing quotes aside. */
const endsSentence = (text: string): boolean => {
  const line = text.trimEnd();
  let end = line.length - 1;
  while (end >= 0 && SENTENCE_CLOSERS.has(line.charAt(end))) {
    end -= 1;
  }
  return SENTENCE_STOPS.has(line.charAt(end));
};

/** A character a word does not end or begin with: a mark or a symbol. */
const isMark = (character: string): boolean =>
  /^[\p{P}\p{S}]$/u.test(character);

/** A word without the marks around it. */
const bareWord = (part: string): string => {
  let start = 0;
  let end = part.length;
  while (start < end && isMark(part.charAt(start))) {
    start += 1;
  }
  while (end > start && isMark(part.charAt(end - 1))) {
    end -= 1;
  }
  return part.slice(start, end);
};

/** A cell's space left and right of its text, as Word's default. */
const CELL_MARGINS = 2 * 108;
/** The longest run of characters a word of a cell can be, read as one. */
const WORD_MAX = 40;
/** The share of letters that makes a run of characters a word, not a
 *  line to fill in or a number. */
const WORD_LETTERS = 0.8;

/** The longest word of a text, by its characters: a line breaks between
 *  words, behind a hyphen or a slash, and at a soft hyphen, never
 *  elsewhere inside a word. */
const longestWordOf = (text: string): number => {
  let longest = 0;
  for (const part of text.split(
    /[\s\u00A0\u00AD\-\u2010\u2011\u2013\u2014/]+/u,
  )) {
    const word = bareWord(part);
    const letters = word.replaceAll(/\P{L}/gu, "").length;
    if (
      word.length <= WORD_MAX &&
      letters >= WORD_LETTERS * word.length &&
      word.length > longest
    ) {
      longest = word.length;
    }
  }
  return longest;
};

/**
 * The narrowest a table can be without a column breaking a word inside:
 * each column as wide as its longest word, set in the template's text, and
 * the margins of its cells. A cell that spans columns gives none of them
 * its words.
 */
const narrowestWidthOf = (context: Context, table: DocxBlock): number => {
  const cells = table.cells;
  if (cells === undefined) {
    return 0;
  }
  const columns = maxOf([0, ...cells.map(({ col }) => col + 1)]);
  const size = context.profile.roles.body?.size ?? TEXT_SIZE;
  const longest = Array.from({ length: columns }, () => 0);
  const rows = new Map<number, NonNullable<DocxBlock["cells"]>>();
  for (const cell of cells) {
    const row = rows.get(cell.row);
    if (row === undefined) {
      rows.set(cell.row, [cell]);
    } else {
      row.push(cell);
    }
  }
  for (const row of rows.values()) {
    const ordered = row.toSorted((left, right) => left.col - right.col);
    for (const [position, cell] of ordered.entries()) {
      const span = (ordered[position + 1]?.col ?? columns) - cell.col;
      if (span !== 1) {
        continue;
      }
      const text = cell.blockIds
        .map((id) => context.blockById.get(id)?.text ?? "")
        .join(" ");
      longest[cell.col] = Math.max(longest[cell.col] ?? 0, longestWordOf(text));
    }
  }
  return longest.reduce(
    (width, characters) =>
      width +
      Math.ceil(characters * size * 10 * CHARACTER_WIDTH) +
      CELL_MARGINS,
    0,
  );
};

/** A paragraph without text: one that can close a turned table's pages. */
const isEmptyLine = ({ kind, text }: DocxBlock): boolean =>
  kind === "paragraph" && text.trim() === "";

/** Whether a block can end a section: a paragraph placed as the source's,
 *  in no contents and joined to no other. */
const canEndSection = (context: Context, block: DocxBlock | undefined) =>
  block?.kind === "paragraph" &&
  !context.index.contentsBlockIds.has(block.id) &&
  (context.proposalById.get(block.id)?.mergedIntoBlockId ?? null) === null;

/** The landscape page of a template's page, its margins as they are. */
const landscapeOf = (page: TemplatePage): TemplatePlanSection => ({
  page: {
    orientation: "landscape",
    width: page.height,
    height: page.width,
    margins: page.margins,
  },
});

/** Where the short lines right above a table begin (a caption, an
 *  exhibit's heading): they go onto the table's pages with it. */
const leadStartOf = (
  topLevel: readonly DocxBlock[],
  position: number,
  ends: ReadonlyMap<string, TemplatePlanSection>,
): number => {
  let first = position;
  for (let lead = 0; lead < LEAD_LINES; lead += 1) {
    const line = topLevel[first - 1];
    if (line === undefined) {
      break;
    }
    if (
      line.kind !== "paragraph" ||
      line.text.trim().length > LEAD_MAX ||
      endsSentence(line.text) ||
      ends.has(line.id)
    ) {
      break;
    }
    first -= 1;
  }
  return first;
};

/** The text a top-level block holds, a table's cells included. */
const textLengthOf = (context: Context, block: DocxBlock): number =>
  block.kind === "table"
    ? [...insideOf(block, context.blockById)].reduce(
        (total, inner) => total + inner.text.length,
        0,
      )
    : block.text.length;

type TurnState = {
  ends: Map<string, TemplatePlanSection>;
  last: TemplatePlanSection | undefined;
  /** Where the table turned last stands, and the end made behind it. */
  previous: { position: number; endsAt: string | null } | null;
};

/** Where a wide table stands among the sections it would turn. */
type TurnPlace = {
  before: DocxBlock | undefined;
  after: DocxBlock | undefined;
  atEnd: boolean;
  /** The end made behind the table turned before, which this one's pages
   *  carry on from; null where they begin anew. */
  continued: string | null;
  /** The block that ends the section the table stands in; null for the
   *  last section. */
  end: DocxBlock | null;
  section: TemplatePlanSection | undefined;
  /** Only empty lines stand between the table and `end`. */
  closes: boolean;
};

const isLandscape = (section: TemplatePlanSection | undefined): boolean =>
  section?.page?.orientation === "landscape";

/** Where a wide table stands; null where its pages cannot be turned. */
const turnPlaceOf = (
  context: Context,
  state: TurnState,
  position: number,
): TurnPlace | null => {
  const { topLevel } = context;
  const { ends, previous } = state;
  const first = leadStartOf(topLevel, position, ends);
  const before = topLevel[first - 1];
  const after = topLevel[position + 1];
  const atEnd = position === topLevel.length - 1;
  // A table with only such lines between it and the one turned before
  // stays on that one's pages.
  const continued =
    previous !== null && previous.position >= first - 1
      ? previous.endsAt
      : null;
  const end = topLevel.slice(position).find(({ id }) => ends.has(id)) ?? null;
  const section = end === null ? state.last : ends.get(end.id);
  // Where only empty lines stand between the table and the end of its
  // section, that end closes the table's pages.
  // A section ends with the paragraph that carries its end: that paragraph
  // stays on the table's pages, so only an empty one closes them.
  const closes =
    end !== null &&
    topLevel.slice(position + 1, topLevel.indexOf(end) + 1).every(isEmptyLine);
  const behind =
    atEnd ||
    closes ||
    (after !== undefined &&
      isEmptyLine(after) &&
      canEndSection(context, after) &&
      !ends.has(after.id));
  const inFront =
    continued !== null ||
    (before !== undefined &&
      canEndSection(context, before) &&
      // A table the source already sets on a landscape page stays there.
      !isLandscape(section));
  return behind && inFront
    ? { before, after, atEnd, continued, end, section, closes }
    : null;
};

/** Sets one wide table on landscape pages; false where it cannot be. */
const turnTable = (
  context: Context,
  state: TurnState,
  position: number,
  landscape: TemplatePlanSection,
): boolean => {
  const place = turnPlaceOf(context, state, position);
  if (place === null) {
    return false;
  }
  const { before, after, atEnd, continued, end, section, closes } = place;
  const { ends } = state;
  // Where a section already ends right above the table's lines, the
  // table's pages begin that section as it began.
  const opens = before !== undefined && ends.has(before.id);
  const start = section === undefined ? undefined : section.start;
  const turned: TemplatePlanSection =
    opens && start !== undefined ? { ...landscape, start } : landscape;
  if (continued !== null) {
    ends.delete(continued);
  } else if (before !== undefined) {
    // The part in front keeps the section's page and its start; the part
    // behind begins on a new page.
    if (!opens) {
      ends.set(before.id, section ?? {});
    }
    const rest: TemplatePlanSection =
      section?.page !== undefined ? { page: section.page } : {};
    if (end !== null && !closes) {
      ends.set(end.id, rest);
    } else if (end === null && state.last !== undefined) {
      state.last = rest;
    }
  }
  const closer = closes ? end : (after ?? null);
  if (atEnd) {
    state.last = turned;
  } else if (closer !== null) {
    ends.set(closer.id, turned);
  }
  // Only an end made here can give way to a table turned behind it.
  state.previous = {
    position,
    endsAt: atEnd || closes ? null : (after?.id ?? null),
  };
  return true;
};

/**
 * Pages turned for tables too wide for the template's page. A table whose
 * columns cannot each hold their longest word across the template's text
 * breaks words inside, a letter or a syllable to a line. It stands in a
 * section of its own on a landscape page instead, the page breaking before
 * it and behind it: the section it stood in ends in front of it, as that
 * section is, and goes on behind it on a new page. Where such tables hold
 * most of a document that keeps no sections of its own, the whole document
 * is set on landscape pages. Every section takes the template's headers
 * and footers; only the first shows a first page's. A table needs a
 * paragraph in front of it and an empty one behind it (or the end of the
 * document) that end no section already: the paragraph that carries a
 * section's end stands on that section's pages.
 */
const wideTableSections = (
  context: Context,
  kept: KeptSections,
): KeptSections => {
  const { profile, topLevel, sections } = context;
  const page = profile.page;
  // Where the source keeps sections of its own, a document that begins on
  // a landscape page keeps its pages; otherwise the output's page is the
  // template's, whatever the source's was.
  if (
    page === undefined ||
    page.width >= page.height ||
    (kept !== NO_KEPT_SECTIONS && sections.at(0)?.orientation === "landscape")
  ) {
    return kept;
  }
  const across = page.width - page.margins.left - page.margins.right;
  const wide = topLevel.flatMap((block, position) =>
    block.kind === "table" && narrowestWidthOf(context, block) > across
      ? [position]
      : [],
  );
  if (wide.length === 0) {
    return kept;
  }
  const landscape = landscapeOf(page);
  const all = topLevel.reduce(
    (total, block) => total + textLengthOf(context, block),
    0,
  );
  const inWide = topLevel
    .filter((_, position) => wide.includes(position))
    .reduce((total, block) => total + textLengthOf(context, block), 0);
  // A turned table fills the text of its page across.
  const turnedAcross = page.height - page.margins.left - page.margins.right;
  if (kept === NO_KEPT_SECTIONS && 2 * inWide >= all) {
    return {
      ends: new Map(),
      last: landscape,
      tableWidths: new Map(
        wide.flatMap((position) => {
          const table = topLevel[position];
          return table === undefined ? [] : [[table.id, turnedAcross]];
        }),
      ),
    };
  }
  const state: TurnState = {
    ends: new Map(kept.ends),
    last: kept.last,
    previous: null,
  };
  const turned = wide.filter((position) =>
    turnTable(context, state, position, landscape),
  );
  return turned.length === 0
    ? kept
    : {
        ends: state.ends,
        last: state.last,
        tableWidths: new Map(
          turned.flatMap((position) => {
            const table = topLevel[position];
            return table === undefined ? [] : [[table.id, turnedAcross]];
          }),
        ),
      };
};

/** Notes the section that begins after `block` when its layout does not
 *  come along: it begins on the same page, or its page or columns are
 *  other than the document's first section has. */
const noteSectionAfter = (context: Context, block: DocxBlock): void => {
  const next = sectionAfter(context, block);
  if (next === undefined) {
    return;
  }
  const base = context.sections.at(0);
  // A section that stays a section keeps its page and its start.
  const kept = context.keptSections.ends.has(block.id);
  const pageDiffers = !kept && pageDiffersFrom(base, next);
  if (
    (!kept && !NEW_PAGE_STARTS.has(next.start)) ||
    pageDiffers ||
    next.columns !== (base?.columns ?? 1)
  ) {
    context.items.push({
      kind: "sectionLayoutNotKept",
      afterBlockId: block.id,
      start: next.start,
      pageDiffers,
      columns: next.columns,
    });
  }
};

/**
 * The placed paragraphs in front of which the source starts a page by
 * something the plan does not place: a page break in a paragraph that is
 * left out, the paragraph's own formatting, or a section that begins on a
 * new page. A paragraph that is placed carries the breaks among its runs
 * itself.
 */
const pageStartsOf = (
  context: Context,
  placed: Placed,
  holders: ReadonlySet<string>,
  contentsHolder: string | null,
): Set<string> => {
  const starts = new Set<string>();
  /** A page start waits for the next block that is placed. */
  let pending = false;
  /** Nothing starts a page in front of the document's first block. */
  let placedAny = false;
  /** Whether anything was placed in front of the paragraph placed last. */
  let placedBeforeLast = false;
  /** A kept blank paragraph starts the page in front of the table that
   *  follows: every start between the two is that one. */
  let held = false;
  for (const block of context.topLevel) {
    noteSectionAfter(context, block);
    if (block.kind === "table") {
      if (pending && placedAny) {
        context.items.push({
          kind: "pageStartNotKept",
          blockId: block.id,
          reason: "table",
        });
      }
      pending = false;
      placedAny = true;
      held = false;
      continue;
    }
    if (holders.has(block.id) || block.id === contentsHolder) {
      // It was kept because the page starts in front of the table, by a
      // break before it, behind it or in the section it closes. With a
      // break of its own among its runs it needs no telling.
      if ((block.pageBreaks ?? 0) === 0) {
        starts.add(block.id);
      }
      pending = false;
      placedAny = true;
      // The one in front of the contents starts their page only: a page
      // the source starts behind its contents starts behind the kept ones.
      held = block.id !== contentsHolder;
      continue;
    }
    if (placed.omitted.has(block.id)) {
      pending ||= !held && breaksPage(block);
    } else if (placed.mergedInto.has(block.id)) {
      // A title joined to its heading has no paragraph to start a page:
      // the heading it joined starts it.
      const head = placed.mergedInto.get(block.id);
      if ((pending || block.pageBreakBefore === true) && head !== undefined) {
        if (placedBeforeLast) {
          starts.add(head);
        }
        context.items.push({
          kind: "pageStartMoved",
          blockId: head,
          fromBlockId: block.id,
        });
      }
      pending = false;
    } else {
      if ((pending || block.pageBreakBefore === true) && placedAny) {
        starts.add(block.id);
      }
      pending = false;
      placedBeforeLast = placedAny;
      placedAny = true;
      held = false;
    }
    pending ||= !held && endsPage(context, block);
  }
  return starts;
};

/** The roles that open a part of the document on a page of its own. */
const PAGE_OPENING_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  "title",
  "articleHeading",
  "annexHeading",
]);

const FRONT_MATTER_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  "title",
  "party",
]);

/** Whether a paragraph may begin a page because of what it is. */
const opensPage = (
  { role, block }: Placement,
  before: Placement | null,
): boolean =>
  PAGE_OPENING_ROLES.has(role) ||
  isSetAsTitle(block) ||
  (role === "signature" && before?.role !== "signature") ||
  (before !== null &&
    FRONT_MATTER_ROLES.has(before.role) &&
    !FRONT_MATTER_ROLES.has(role));

/** A page of the source with less text than this was cut short on
 *  purpose (a title page, a page of signatures): its end is no accident
 *  of the source's pagination. A full page of a contract holds three to
 *  four times as much. */
const SHORT_PAGE_CHARS = 1200;

/**
 * Keeps a page start only where a part of the document begins: in front
 * of a title, an article or an annex, in front of the signatures, behind
 * the title page, behind a page the source cut short, and where a section
 * of the source begins on a new page. A start anywhere else was set to
 * fit the source's pages; in the template's type and margins it would
 * leave a page part empty. It is dropped and the note names the block. A
 * blank paragraph kept to start the page in front of a table is not
 * touched.
 */
const dropLoosePageStarts = (
  context: Context,
  placed: Placed,
  holders: ReadonlySet<string>,
): void => {
  let before: Placement | null = null;
  let sectionBegins = false;
  /** The text of the source since its last page start. */
  let pageChars = 0;
  /** Whether the first article is still to come. */
  let frontMatter = context.profile.frontMatterEndsPage === false;
  for (const block of context.topLevel) {
    const placement =
      block.kind === "table" ? undefined : placed.placementById.get(block.id);
    const starts = placed.pageStarts.has(block.id);
    const droppable =
      placement !== undefined &&
      starts &&
      !holders.has(block.id) &&
      !sectionBegins;
    // Between the front matter and the first article the template decides:
    // where its own sample runs on, so does the document.
    const flowsOn =
      placement !== undefined &&
      frontMatter &&
      (placement.role === "articleHeading" ||
        (before !== null &&
          FRONT_MATTER_ROLES.has(before.role) &&
          !FRONT_MATTER_ROLES.has(placement.role)));
    if (droppable && flowsOn) {
      placed.pageStarts.delete(block.id);
      context.items.push({
        kind: "pageStartDropped",
        blockId: block.id,
        reason: "templateFlowsOn",
      });
    } else if (
      droppable &&
      pageChars >= SHORT_PAGE_CHARS &&
      !opensPage(placement, before)
    ) {
      placed.pageStarts.delete(block.id);
      context.items.push({
        kind: "pageStartDropped",
        blockId: block.id,
        reason: "opensNoPart",
      });
    }
    frontMatter &&= placement?.role !== "articleHeading";
    // The page is measured from where the source starts it: a start moved
    // in front of a heading does not make the heading part of that page.
    pageChars =
      starts || block.pageBreakBefore === true || (block.pageBreaks ?? 0) > 0
        ? 0
        : pageChars;
    pageChars += [block, ...insideOf(block, context.blockById)].reduce(
      (sum, { text }) => sum + text.trim().length,
      0,
    );
    if (placement === undefined) {
      before = block.kind === "table" ? null : before;
      sectionBegins ||= endsPage(context, block);
    } else {
      before = placement;
      sectionBegins = endsPage(context, block);
    }
  }
};

/** The roles whose paragraphs a list numbers level by level. */
const HANGING_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  ...LEVEL_ROLES,
  "recital",
]);

/**
 * The indent of a paragraph whose number is text: the one its level gives
 * the paragraphs it numbers, so the number stands where theirs do and the
 * text is aligned under itself. Null for a paragraph without a label, for
 * a heading, and where the level states no hanging indent.
 */
const hangOf = (
  { profile }: Context,
  { block, entry, level, borrowedLevel, role }: Placement,
): TemplatePlanIndent | null => {
  const labelled = entry !== null || shownLabelOf(block) !== null;
  // A party's numbered heading line without a style of the template for
  // it hangs its number as a clause's would.
  const partyHead = role === "party" && entry !== null;
  const provision =
    HANGING_ROLES.has(role) ||
    partyHead ||
    (role === "articleHeading" && runsOn(block, entry));
  if (!labelled || !provision) {
    return null;
  }
  // A role the template numbers by no level of its own (a recital under a
  // template without recitals) hangs its number as a clause's would too.
  const beside =
    level ??
    borrowedLevel ??
    (partyHead ? null : profile.roles[role]?.numbering) ??
    profile.roles.clause1?.numbering ??
    null;
  const left = beside?.indent.left ?? null;
  const hanging = beside?.indent.hanging ?? null;
  return left === null || hanging === null || hanging <= 0
    ? null
    : { left, hanging };
};

/** A label typed at the start of a paragraph's text, a tab behind it: a
 *  number or letter (`1.`, `a)`, `(iv)`) or a mark (`•`, `-`). */
const TYPED_LABEL =
  /^(?:(?<count>\(?(?:\d{1,3}|[a-z]|[ivxlc]{1,6})[.)])|(?<mark>[\u2022\u00B7\u25AA\u25CF\u25E6\u2013\u2014\-*\uF0A7\uF0B7]))\t/u;

/** A list's label of that shape: a short count or a mark, not a word. */
const COUNT_OR_MARK =
  /^(?:\(?(?:\d{1,3}|[a-z]|[ivxlc]{1,6})[.)]|[\u2022\u00B7\u25AA\u25CF\u25E6\u2013\u2014\-*\uF0A7\uF0B7])$/u;

/** Roles of running text, whose styles hang nothing of their own. */
const RUNNING_TEXT_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  "body",
  "continuation",
]);

/**
 * The indent of running text that opens with a label as text: one typed
 * in front of it (`1.` and a tab, a bullet and a tab), or one the source's
 * own list printed and no list of the template does. The style of running
 * text hangs nothing, so a tab behind the label ends at the next default
 * stop and the lines below it come back under the label. It hangs instead:
 * the label stands where the style sets the text, the text one step in, as
 * the template's own list steps its levels in (its bullets', for a mark).
 * Null for any other paragraph, a label that is a word (`First`), a line
 * set in a style of its own, and where the template states no step.
 */
const typedLabelHangOf = (
  { profile }: Context,
  { block, role, styleId }: Placement,
): TemplatePlanIndent | null => {
  // Only in the role's own style: a line set in another (a contents
  // entry) keeps the indent that style gives it.
  const style = profile.roles[role];
  if (
    !RUNNING_TEXT_ROLES.has(role) ||
    style === null ||
    style.styleId !== styleId
  ) {
    return null;
  }
  const typed = TYPED_LABEL.exec(block.text)?.groups;
  const shown = shownLabelOf(block);
  if (
    typed === undefined &&
    (shown === null ||
      !(COUNT_OR_MARK.test(shown) || block.numbering?.bullet === true))
  ) {
    return null;
  }
  const mark =
    typed?.["mark"] !== undefined || block.numbering?.bullet === true;
  const step =
    (mark ? profile.roles.bullet?.numbering?.indent.hanging : undefined) ??
    profile.roles.clause1?.numbering?.indent.hanging ??
    null;
  if (step === null || step <= 0) {
    return null;
  }
  return { left: (style.indentLeft ?? 0) + step, hanging: step };
};

/** Where the text of a placed paragraph starts, from the left margin. */
const textStartOf = (context: Context, placement: Placement): number => {
  const { profile } = context;
  const { entry, level, borrowedLevel, role, pattern } = placement;
  const numberedAt = level ?? borrowedLevel;
  // A bullet has no entry of its own: its text starts where its level's;
  // so does a label counted with its siblings.
  if (
    (entry !== null || pattern?.numFmt === "bullet" || placement.numbered) &&
    numberedAt !== null
  ) {
    return numberedAt.indent.left ?? 0;
  }
  // A number written as text, or counted by the source's own list,
  // hangs as a list of the template would.
  const hang = hangOf(context, placement);
  if (hang?.left !== undefined) {
    return hang.left;
  }
  // Unnumbered text of a provision stands under the text of its clause.
  return role === "continuation"
    ? (profile.roles.clause1?.numbering?.indent.left ?? 0)
    : 0;
};

/**
 * A bullet that borrows its level hangs from the paragraph its list
 * belongs to: its mark stands where that paragraph's text starts, its text
 * one hanging step further.
 */
const hangBullet = (
  context: Context,
  bullet: Placement,
  lead: Placement | null,
): void => {
  // The template's own bullet level sets its mark for one place on the
  // page. Under a paragraph whose text starts elsewhere (a clause of a
  // template whose bullet style was made for another column or another
  // depth) the mark would stand far from that text: the bullet then hangs
  // from its paragraph as a bullet without a level of its own does.
  const own = bullet.level;
  if (own !== null && bullet.pattern?.numFmt === "bullet" && lead !== null) {
    const step = own.indent.hanging ?? 0;
    const mark = (own.indent.left ?? 0) - step;
    if (
      step > 0 &&
      Math.abs(mark - textStartOf(context, lead)) > BULLET_DRIFT
    ) {
      bullet.level = null;
      bullet.borrowedLevel = own;
    } else {
      return;
    }
  }
  const beside = bullet.borrowedLevel;
  if (beside === null || bullet.pattern?.numFmt !== "bullet" || lead === null) {
    return;
  }
  const step = beside.indent.hanging ?? beside.indent.left ?? 0;
  if (step <= 0) {
    return;
  }
  bullet.borrowedLevel = {
    ...beside,
    indent: {
      left: textStartOf(context, lead) + step,
      hanging: step,
      firstLine: null,
    },
  };
};

/**
 * Whether an unnumbered line stands inside a list of bullets: right behind
 * a bullet and right in front of another of the same list (a bullet's
 * text broken over two paragraphs). The bullets behind it belong to the
 * paragraph the list began under, not to this line.
 */
const continuesBulletList = (
  line: Placement,
  before: Placement | undefined,
  next: DocxBlock | undefined,
): boolean =>
  before?.pattern?.numFmt === "bullet" &&
  shownLabelOf(line.block) === null &&
  // A provision with a label of its own, typed or numbered, ends the run.
  line.entry === null &&
  !line.numbered &&
  next?.kind === "paragraph" &&
  isBulleted(next) &&
  next.numbering?.numId === before.block.numbering?.numId;

const HEADING_TEXT_MAX = 160;
/** How far, in twentieths of a point, a bullet's mark may stand from the
 *  text of the paragraph its list belongs to (15 pt). */
const BULLET_DRIFT = 300;

/**
 * Whether a paragraph read as an article's heading is one on the page: a
 * label with a title, not a numbered paragraph of running text (clause
 * `1.` of an agreement without headings).
 */
const headsText = (
  { titleOf }: Placed,
  { role, block, entry }: Placement,
): boolean => {
  if (role !== "articleHeading") {
    return false;
  }
  const text = block.text.slice(entry?.manualLength ?? 0).trim();
  return (
    titleOf.has(block.id) ||
    (text.length <= HEADING_TEXT_MAX && !/[.;:,]$/u.test(text))
  );
};

/**
 * Moves a page start that falls between an article's heading and the block
 * it heads in front of the heading: a heading does not end a page. Several
 * heading lines in a row (a heading and a title that could not join it)
 * move as one. Nothing starts a page in front of the document's first
 * block, so a start behind a heading that opens the document is dropped.
 */
const keepHeadingsWithBody = (context: Context, placed: Placed): void => {
  /** The heading lines placed last, with nothing placed after them. */
  let headings: string[] = [];
  let placedBefore = false;
  let placedBeforeHeadings = false;
  for (const block of context.topLevel) {
    if (block.kind === "table") {
      headings = [];
      placedBefore = true;
      continue;
    }
    const placement = placed.placementById.get(block.id);
    if (placement === undefined) {
      continue;
    }
    const first = headings.at(0);
    if (first !== undefined && placed.pageStarts.has(block.id)) {
      placed.pageStarts.delete(block.id);
      if (placedBeforeHeadings) {
        placed.pageStarts.add(first);
      }
      context.items.push({
        kind: "pageStartMoved",
        blockId: first,
        fromBlockId: block.id,
      });
    }
    if (headsText(placed, placement)) {
      if (headings.length === 0) {
        placedBeforeHeadings = placedBefore;
      }
      headings.push(block.id);
    } else {
      headings = [];
    }
    placedBefore = true;
  }
};

/** A line of a label, tabs and a value: `IČO:`, a tab, the number. */
const LABELLED_LINE = /^(?<label>[^\t\n]{1,40})(?<tabs>\t+)\S/u;
/** The same outside the parties' block, where only a label that ends in a
 *  colon tells such a line from text with a tab in it. */
const COLON_LABEL = /:[ \u00A0]*$/u;
/** The width of an average character, as a share of the font's size. */
const CHARACTER_WIDTH = 0.55;
/** The size text is taken to have where the template states none, in
 *  half-points. */
const TEXT_SIZE = 22;
/** The space between the widest label and the values, in twentieths of a
 *  point. */
const LABEL_GAP = 170;
/** The tabs a line types in front of its last one end a point apart in
 *  front of the shared stop, so the last tab of every line ends at it. */
const TAB_STEP = 20;
/** As many stops as fit in the gap behind the widest label: a source that
 *  tabbed its values into place over default stops types that many. */
const TAB_STOPS_MAX = 8;

type LabelledLine = {
  blockId: string;
  labelEnd: number;
  tabs: number;
  /** Where a line that hangs its first line ends its hanging indent: a
   *  tab of the first line stops there too. Null for a line that hangs
   *  nothing. */
  hangingLeft: number | null;
};

/** Where a party line's label ends, from the left margin, and how many
 *  tabs follow it; null for a line without the shape or a style whose
 *  indent is not known. */
const labelledLine = (
  { profile }: Context,
  { block, styleId, role, numbered }: Placement,
  own: TemplatePlanIndent | undefined,
): LabelledLine | null => {
  const read = LABELLED_LINE.exec(block.text)?.groups;
  const parts =
    read !== undefined &&
    !numbered &&
    block.label === null &&
    (role === "party" || COLON_LABEL.test(read["label"] ?? ""))
      ? read
      : undefined;
  const style = Object.values(profile.roles).find(
    (target) => target?.styleId === styleId,
  );
  // The line's own indent, where the plan gives it one, sets where its
  // first line starts; else its style's.
  const hanging = own?.hanging ?? 0;
  const ownLeft = own?.left;
  const indentLeft =
    ownLeft === undefined ? style?.indentLeft : ownLeft - hanging;
  if (parts === undefined || indentLeft === undefined) {
    return null;
  }
  const width =
    (parts["label"] ?? "").length *
    (style?.size ?? TEXT_SIZE) *
    10 *
    CHARACTER_WIDTH;
  return {
    blockId: block.id,
    labelEnd: (indentLeft ?? 0) + Math.ceil(width),
    tabs: (parts["tabs"] ?? "").length,
    hangingLeft: ownLeft !== undefined && hanging > 0 ? ownLeft : null,
  };
};

/**
 * Gives the lines of a label, a tab and a value one tab stop behind the
 * widest label of their block: the details of the parties, and such lines
 * anywhere else. The template's style for them has no stop of its own, so
 * a tab ends at the next default stop and every value starts where its
 * label happens to end. A block is the paragraphs in one style that follow
 * each other; a table, a paragraph a list numbers and another style end
 * it, but for a line of a label and a value right behind it. The text
 * stays as it is.
 */
/** Hanging indents this close, in twentieths of a point, stand at one place. */
const HANGING_SAME = 20;

const alignPartyLines = (context: Context, placed: Placed): void => {
  let run: LabelledLine[] = [];
  let style: string | null = null;
  const close = (): void => {
    if (run.length >= 2) {
      const widest = maxOf(run.map(({ labelEnd }) => labelEnd));
      // Lines that hang their first line stop a tab at their hanging
      // indent: where every such indent lies beyond the labels, the shared
      // stop is there, so the other lines' values meet theirs.
      const hangs = run.flatMap(({ hangingLeft }) =>
        hangingLeft === null ? [] : [hangingLeft],
      );
      // A paragraph's hanging indent is a stop of its own, so the shared
      // stop is a hanging one only where every such line hangs at one place
      // (within a point), the nearest of them, and only where each line's
      // stops all stand beyond its label.
      const hanging =
        hangs.length > 0 &&
        maxOf(hangs) - minOf(hangs) <= HANGING_SAME &&
        minOf(hangs) >= widest
          ? minOf(hangs)
          : undefined;
      const clearsLabels = (stop: number): boolean =>
        run.every(
          ({ labelEnd, tabs }) =>
            stop - (Math.min(Math.max(tabs, 1), TAB_STOPS_MAX) - 1) * TAB_STEP >
            labelEnd,
        );
      // The source's own stops, where every line has the same and its
      // values start behind the widest label: they are kept as they are.
      const own = sharedSourceStops(context, run, widest + LABEL_GAP);
      if (own !== null) {
        for (const { blockId } of run) {
          placed.tabStops.set(blockId, own);
          placed.tabStopsOnly.add(blockId);
        }
        run = [];
        return;
      }
      const first =
        hanging !== undefined && clearsLabels(hanging)
          ? hanging
          : widest + LABEL_GAP;
      for (const { blockId, tabs } of run) {
        // As many stops as the line has tabs, the last one the shared one.
        const count = Math.min(Math.max(tabs, 1), TAB_STOPS_MAX);
        placed.tabStops.set(
          blockId,
          Array.from(
            { length: count },
            (_, index) => first - (count - 1 - index) * TAB_STEP,
          ),
        );
      }
    }
    run = [];
  };
  for (const block of context.topLevel) {
    const placement =
      block.kind === "table" ? undefined : placed.placementById.get(block.id);
    if (placement === undefined) {
      // A paragraph that is left out parts nothing; a table does.
      if (block.kind === "table") {
        close();
      }
      continue;
    }
    const line = labelledLine(
      context,
      placement,
      placed.itemIndents.get(block.id),
    );
    // A labelled line right behind others of a block stays in it in
    // another style too (a note line of a list of annexes read as text of
    // its own).
    const continues = line !== null && run.length > 0;
    if (
      (placement.styleId !== style && !continues) ||
      placement.numbered ||
      block.label !== null
    ) {
      close();
    }
    style = placement.styleId;
    if (line !== null) {
      run.push(line);
    }
  }
  close();
};

/** How far left of an item's text a line may start and still stand under
 *  it: a millimetre, in twentieths of a point. */
const UNDER_ITEM_TOLERANCE = 60;

const ITEM_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  ...LEVEL_ROLES,
  "recital",
  "bullet",
]);

const UNNUMBERED_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  "continuation",
  "body",
  "annexList",
]);

/** Whether a placed paragraph shows a number or a mark a list prints, or
 *  one that is to be: a typed label that stays typed is text of its line
 *  (`Příloha č. 1 – Ceník` in a list of annexes). */
const showsLabel = ({ entry, block, numbered }: Placement): boolean =>
  (entry !== null && numbered) || shownLabelOf(block) !== null;

/** Whether a line can have others set under its text. */
const leadsLines = ({
  role,
  pattern,
  block,
  entry,
  numbered,
}: Placement): boolean =>
  ITEM_ROLES.has(role) ||
  pattern?.numFmt === "bullet" ||
  // A label the index does not read, counted with its siblings.
  (entry === null && numbered) ||
  // Running text numbered like an article reads as the clause it is.
  (role === "articleHeading" && runsOn(block, entry));

/**
 * Whether the source sets an unnumbered line under the text of the item in
 * front of it: its first line starts where the item's text does, or
 * further in.
 */
const standsUnder = (line: Placement, item: Placement): boolean => {
  const own = line.block.indent;
  const above = item.block.indent;
  if (own === undefined || above === undefined || above.left <= 0) {
    return false;
  }
  // A line that hangs a mark of its own in front (a box, a dash) starts
  // at that mark; one that opens with a tab starts at the next stop, at
  // most a default tab further in.
  const start = own.left + own.firstLine;
  const reach = line.block.text.startsWith("\t") ? DEFAULT_TAB : 0;
  return start + reach >= above.left - UNDER_ITEM_TOLERANCE;
};

/** Word's default tab stop, in twentieths of a point. */
const DEFAULT_TAB = 708;

/** Where the text of a numbered item starts in the output: at its role's
 *  level, which a spare level standing in for it takes the indent of. */
const numberedTextStartOf = (
  { profile }: Context,
  { role, level }: Placement,
): number | null =>
  (profile.roles[role]?.numbering ?? level)?.indent.left ?? null;

/**
 * Whether a numbered line reads as a heading the items under it do not
 * hang from: centred, or set in capitals (`A. COMMON STOCK`).
 */
const headsItems = ({ block, entry }: Placement): boolean => {
  const text = block.text.slice(entry?.manualLength ?? 0);
  const letters = text.replace(/[^\p{L}]/gu, "");
  return (
    block.alignment === "center" ||
    (letters.length > 1 && letters === letters.toUpperCase())
  );
};

/**
 * Keeps an item deeper than the item it belongs to. The template has fewer
 * levels than a deep source list (`(A)` under `(iv)` under `(a)`): the
 * spare level that numbers the deepest items takes the indent of a
 * shallower one and would set them left of the item they belong to. Such
 * an item hangs one step in from its parent's text instead. Where the
 * template sets a level at its parent's indent (`1.1` and `1.1.1` aligned)
 * that is its house style and stays. Every paragraph of the source's list
 * closes the deeper items in front of it; a heading, a bullet and a line
 * set as a heading are nobody's parent.
 */
const nestDeeperItems = (context: Context, placed: Placed): void => {
  const stacks = new Map<number, { ilvl: number; start: number | null }[]>();
  for (const placement of placed.placements) {
    const { block, numbered, role } = placement;
    const source = block.numbering;
    if (source === null || context.tableOf.has(block.id)) {
      continue;
    }
    let stack = stacks.get(source.abstractNumId);
    if (stack === undefined) {
      stack = [];
      stacks.set(source.abstractNumId, stack);
    }
    while ((stack.at(-1)?.ilvl ?? -1) >= source.ilvl) {
      stack.pop();
    }
    const start =
      numbered &&
      placement.pattern?.numFmt !== "bullet" &&
      LEVEL_ROLES.some((level) => level === role)
        ? numberedTextStartOf(context, placement)
        : null;
    if (start === null) {
      stack.push({ ilvl: source.ilvl, start: null });
      continue;
    }
    const parent = stack.at(-1)?.start ?? null;
    const hanging = placement.level?.indent.hanging ?? null;
    let own = start;
    if (parent !== null && start < parent && hanging !== null && hanging > 0) {
      own = parent + hanging;
      placed.nestedIndents.set(block.id, { left: own, hanging });
    }
    stack.push({
      ilvl: source.ilvl,
      start: headsItems(placement) ? null : own,
    });
  }
};

/**
 * The indent of a line set under an item whose text starts at `start`. A
 * line that hangs a mark of its own in front of its text (a typed dash, a
 * box) keeps that hanging: the mark stands where the item's text starts,
 * the line's text one hanging step further in, as in the source.
 */
const underItemIndent = (
  start: number,
  { block }: Placement,
): TemplatePlanIndent => {
  const hanging = -(block.indent?.firstLine ?? 0);
  if (hanging > 0) {
    return { left: start + hanging, hanging };
  }
  // A line that opens with a tab: the tab reaches the item's text from a
  // hanging indent, as it reached it in the source.
  return block.text.startsWith("\t") && start > 0
    ? { left: start, hanging: Math.min(start, DEFAULT_TAB) }
    : { left: start };
};

/**
 * Sets the unnumbered lines that continue a numbered item under that
 * item's text: the address lines under `(i)`, a second paragraph of a
 * lettered point. The template's style for unnumbered text has one indent,
 * made for text under a clause; under a deeper item it would stand left of
 * the text it belongs to. A table, a heading and a paragraph the source
 * sets further out end the item.
 */
const indentContinuations = (
  context: Context,
  placed: Placed,
  { settled = false }: { settled?: boolean } = {},
): void => {
  let item: Placement | null = null;
  for (const block of context.topLevel) {
    const placement =
      block.kind === "table" ? undefined : placed.placementById.get(block.id);
    if (placement === undefined) {
      item = block.kind === "table" ? null : item;
      continue;
    }
    if (showsLabel(placement)) {
      item = leadsLines(placement) ? placement : null;
      continue;
    }
    if (
      item !== null &&
      UNNUMBERED_ROLES.has(placement.role) &&
      standsUnder(placement, item)
    ) {
      // Once the lists are settled, only the lines still set under an item
      // the source's own list numbers move: that list sets its text where
      // the source does. An item hung in from its parent has its text where
      // it hangs.
      if (
        !settled ||
        (item.sourceList !== null && placed.itemIndents.has(block.id))
      ) {
        placed.itemIndents.set(
          block.id,
          underItemIndent(
            placed.nestedIndents.get(item.block.id)?.left ??
              textStartOf(context, item),
            placement,
          ),
        );
      }
    } else {
      item = null;
    }
  }
};

/**
 * Whether the source brings an unnumbered line back to the margin behind a
 * provision whose text it indents: the line starts at the margin, the
 * provision's text does not.
 */
const standsAtMargin = (line: Placement, item: Placement): boolean => {
  // A manifest that reports the provision's indent reports every indent:
  // a line without one has none.
  const own = line.block.indent ?? { left: 0, firstLine: 0 };
  const above = item.block.indent;
  return (
    above !== undefined &&
    above.left > UNDER_ITEM_TOLERANCE &&
    own.left <= UNDER_ITEM_TOLERANCE &&
    own.left + own.firstLine <= UNDER_ITEM_TOLERANCE
  );
};

/**
 * Sets at the margin the unnumbered lines the source sets there behind an
 * indented provision: the sentence that closes a part, a date, a line that
 * opens what follows. The template's style for unnumbered text is made for
 * text under a clause and indents it; a line the source brings back to the
 * margin is no part of the clause above it and takes the style of plain
 * text.
 *
 * Only in a document that sets most of its unnumbered lines under their
 * provision's text: there the margin is a choice. One that sets them all
 * at the margin makes none, and its lines stay under their clauses.
 */
const setMarginLines = (context: Context, placed: Placed): void => {
  const plain = context.profile.roles.body?.styleId;
  const atMargin: Placement[] = [];
  let under = 0;
  let item: Placement | null = null;
  /** Whether the line placed last is one of `atMargin`. */
  let opensList = false;
  for (const block of context.topLevel) {
    const placement =
      block.kind === "table" ? undefined : placed.placementById.get(block.id);
    if (placement === undefined) {
      // A list behind a table is not opened by the line in front of it.
      opensList &&= block.kind !== "table";
      continue;
    }
    if (showsLabel(placement)) {
      // A list of bullets hangs from the line that opens it: that line
      // stays where the bullets expect it.
      if (placement.pattern?.numFmt === "bullet" && opensList) {
        atMargin.pop();
      }
      item = placement;
      opensList = false;
      continue;
    }
    opensList = false;
    if (item !== null && placement.role === "continuation") {
      if (standsAtMargin(placement, item)) {
        atMargin.push(placement);
        opensList = true;
      } else if (standsUnder(placement, item)) {
        under += 1;
      }
    }
  }
  if (plain === undefined || under <= atMargin.length) {
    return;
  }
  for (const placement of atMargin) {
    placement.styleId = plain;
  }
};

/** The longest line that keeps the alignment the source sets it in. */
const SET_LINE_MAX = 160;

/** Roles of running text in front of the provisions. */
const FRONT_TEXT_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  "body",
  "continuation",
  "party",
]);

/** The alignment a source paragraph is set apart by, or undefined. */
const setApartOf = ({
  alignment,
}: DocxBlock): TemplatePlanAlignment | undefined =>
  alignment === "center" || alignment === "right" ? alignment : undefined;

/**
 * Keeps short lines in front of the first article where the source sets
 * them: centred (the line in brackets under the title, an `a` between two
 * parties) or at the right margin (`- dále jen „Strana 1“ -`). The text
 * styles of a template set every line at the left; these lines are laid
 * out by hand in the firm's own documents too. A document without article
 * headings has no such front matter and keeps its styles' alignment.
 */
const alignFrontLines = (context: Context, placed: Placed): void => {
  const firstArticle = placed.placements.find(
    ({ role }) => role === "articleHeading",
  );
  if (firstArticle === undefined) {
    return;
  }
  for (const block of context.topLevel) {
    if (block.index >= firstArticle.block.index) {
      return;
    }
    const placement =
      block.kind === "table" ? undefined : placed.placementById.get(block.id);
    const alignment = setApartOf(block);
    // A bullet is no number: a line led by one (`- nachstehend „X“
    // genannt -`, a dash an editor turned into a list) is still set apart.
    const bullet = placement?.pattern?.numFmt === "bullet";
    if (
      placement !== undefined &&
      alignment !== undefined &&
      FRONT_TEXT_ROLES.has(placement.role) &&
      (bullet || !showsLabel(placement)) &&
      block.text.trim().length <= SET_LINE_MAX &&
      !block.text.includes("\t")
    ) {
      placed.alignments.set(block.id, alignment);
      // Set between the margins, not inside the indent of a text style; a
      // bullet's list sets its indent.
      if (!bullet) {
        placement.styleId =
          context.profile.roles.body?.styleId ?? placement.styleId;
      }
    }
  }
};

const TITLE_LINE_MAX = 80;

/** How deep a provision stands; a role outside the provisions has none. */
const PROVISION_DEPTH: Partial<Record<HouseStyleRole, number>> = {
  articleHeading: 0,
  clause1: 1,
  clause2: 2,
  clause3: 3,
  letter: 4,
  roman: 5,
  bullet: 6,
};

/**
 * Whether a line heads the paragraph after it without being set as a
 * heading: a provision that is one short line in front of the provisions
 * under it (`2. Implementation plan` in front of `2.1`), or a heading of
 * the source placed as text. A heading's own style keeps a heading with
 * its text; these lines have a text style, which does not.
 */
const headsNext = (
  placed: Placed,
  line: Placement,
  next: Placement,
): boolean => {
  const { role, block, entry } = line;
  const heading =
    role === "articleHeading"
      ? headsText(placed, line)
      : role === "annexHeading" || role === "title";
  const text = block.text.slice(entry?.manualLength ?? 0).trim();
  // A paragraph read as a heading without a number heads what follows it
  // whatever its length or first letter: the reading already judged those.
  if (role === "heading" && text !== "") {
    return true;
  }
  if (
    heading ||
    text === "" ||
    text.length > TITLE_LINE_MAX ||
    !/^[\p{Lu}\p{N}§]/u.test(text) ||
    /[;,]$/u.test(text)
  ) {
    return false;
  }
  // A heading without a number may be set in a text style, where the
  // template has none for it.
  if (
    role === "heading" ||
    (block.outlineLevel !== null && !/[.:]$/u.test(text))
  ) {
    return true;
  }
  const own = PROVISION_DEPTH[role];
  const under = PROVISION_DEPTH[next.role];
  return (
    entry !== null && own !== undefined && under !== undefined && under > own
  );
};

/**
 * The lines that stay on the page of the paragraph after them. Not a line
 * in front of a table or of a page start, nor the last of a section.
 */
const keepLinesWithBody = (context: Context, placed: Placed): void => {
  let line: Placement | null = null;
  for (const block of context.topLevel) {
    if (block.kind === "table") {
      line = null;
      continue;
    }
    const next = placed.placementById.get(block.id);
    if (next === undefined) {
      continue;
    }
    if (
      line !== null &&
      !placed.pageStarts.has(block.id) &&
      !context.keptSections.ends.has(line.block.id) &&
      headsNext(placed, line, next)
    ) {
      placed.keptWithNext.add(line.block.id);
    }
    line = next;
  }
};

/** The line a letter closes with: `S pozdravem`, `Yours sincerely`, `Mit
 *  freundlichen Grüßen`, with or without its comma. */
const VALEDICTION =
  /^(?:s[ \u00A0](?:(?:přátelským|uctivým|srdečným)[ \u00A0])?(?:pozdravem|pozdravom)|s[ \u00A0](?:veškerou[ \u00A0])?úctou|s[ \u00A0]přáním[ \u00A0].{1,40}|yours[ \u00A0](?:sincerely|faithfully|truly)|(?:kind|best|warm)[ \u00A0]regards|sincerely(?:[ \u00A0]yours)?|mit[ \u00A0](?:freundlichen|besten|herzlichen)[ \u00A0]grüßen|hochachtungsvoll)[,.!]?$/iu;
/** The lines a closing has at most under the line it closes with, and how
 *  long such a line is: a name, a function, a firm. */
const CLOSING_LINES_MAX = 6;
const CLOSING_LINE_MAX = 80;

/**
 * A letter's closing stays on one page: the line the letter closes with,
 * the signatory's lines under it, and the end of the paragraph in front of
 * them. Otherwise a name can stand alone on a last page. A closing is read
 * only at the end of the document: nothing but a few short lines follows the
 * line it closes with, and no table.
 */
const keepClosingTogether = (context: Context, placed: Placed): void => {
  let lines: DocxBlock[] = [];
  let closesAt = -1;
  for (const block of context.topLevel) {
    // A table ends what could close with the lines behind it: the
    // paragraph in front of the table stays with the table, not with them.
    if (block.kind === "table") {
      lines = [];
      closesAt = -1;
      continue;
    }
    if (!placed.placementById.has(block.id)) {
      continue;
    }
    if (VALEDICTION.test(block.text.trim())) {
      closesAt = lines.length;
    }
    lines.push(block);
  }
  const under = closesAt === -1 ? [] : lines.slice(closesAt + 1);
  if (
    closesAt === -1 ||
    under.length > CLOSING_LINES_MAX ||
    under.some(({ text }) => text.trim().length > CLOSING_LINE_MAX)
  ) {
    return;
  }
  // The paragraph in front of the closing keeps its last lines with it.
  for (const [position, line] of lines.entries()) {
    const next = lines[position + 1];
    if (
      position >= closesAt - 1 &&
      next !== undefined &&
      !placed.pageStarts.has(next.id) &&
      !context.keptSections.ends.has(line.id)
    ) {
      placed.closingLines.add(line.id);
    }
  }
};

/**
 * The paragraph kept to start the contents' page, once the paragraphs are
 * placed: it has no page to start where the contents are not kept after
 * all and would leave one empty, so there it is left out like any blank
 * paragraph.
 */
const settledContentsHolder = (
  context: Context,
  placed: Placed,
  holder: string | null,
  tableHolders: ReadonlySet<string>,
): string | null => {
  if (holder === null || keepsContents(context, placed)) {
    return holder;
  }
  // Kept for a table as well, it stays for the table.
  if (tableHolders.has(holder)) {
    return null;
  }
  placed.placements = placed.placements.filter(
    ({ block }) => block.id !== holder,
  );
  placed.omitted.set(holder, "empty");
  return null;
};

/** Why a paragraph of the source is left out with what it carries, if it
 *  is. `held` says the source starts a page in front of it or it is kept
 *  for a section or a table. */
const leftOutOfSource = (
  context: Context,
  block: DocxBlock,
  held: boolean,
): "sourceToc" | "pageArtifact" | null => {
  // The source's own contents give way to the template's; a template
  // without contents keeps the source's, so no entry goes missing. A
  // part's own contents behind the first stay: the template's list the
  // whole document, not that part.
  if (
    context.index.contentsBlockIds.has(block.id) &&
    !context.index.localContentsBlockIds.has(block.id) &&
    context.profile.regions.contents.length > 0
  ) {
    return "sourceToc";
  }
  // A paragraph that holds nothing but marks of the source's page goes
  // with them, unless it is held: then it stays, without its marks.
  return goesWithPageMarks(context, block, held) ? "pageArtifact" : null;
};

/** An automatic bullet: a mark of a font, which no engine writes as text. */
const isListBullet = (block: DocxBlock): boolean =>
  isBulleted(block) && shownLabelOf(block) !== null;

/** The placements of a table's cell paragraphs that have a reading; one
 *  without is placed with its table. A bullet without one keeps its mark
 *  as a bullet of the body does, on the template's bullet level. */
const cellPlacementsOf = (context: Context, table: DocxBlock): Placement[] =>
  insideOf(table, context.blockById).flatMap((inner) => {
    if (inner.kind !== "paragraph") {
      return [];
    }
    const role =
      roleOf(context, inner) ?? (isListBullet(inner) ? "body" : null);
    return role === null ? [] : [placementOf(context, inner, role)];
  });

/**
 * Whether a title paragraph joins the heading placed right in front of it,
 * the heading it was read as the title of.
 */
const joinsItsHeading = (
  context: Context,
  { titleOf }: Placed,
  {
    title,
    head,
    startsPage,
  }: { title: DocxBlock; head: string; startsPage: ReadonlySet<string> },
): boolean => {
  const headBlock = context.blockById.get(head);
  // An article's heading takes the page start with it: the page starts
  // in front of the heading, and the title joins it as on any page.
  const movesWithHead =
    headBlock !== undefined && roleOf(context, headBlock) === "articleHeading";
  return (
    !titleOf.has(head) &&
    !context.exclusions.merges.has(head) &&
    // A paragraph mark somebody inserted stays the mark of its paragraph.
    !endsInInsertedMark(headBlock) &&
    // Any other title that starts a page is a line of its own: joined to
    // its heading it would stay on the page before. So is one behind the
    // end of a section that stays a section: it belongs to the next.
    (movesWithHead || !startsPage.has(title.id)) &&
    !context.keptSections.ends.has(head)
  );
};

/** A placement for every paragraph that gets one, in document order. */
const placeParagraphs = (context: Context): Placed => {
  const { topLevel, proposalById } = context;
  const pageHolders = pageHoldersBeforeTables(context);
  const contentsHolder = pageHolderBeforeContents(context);
  // A blank paragraph that ends a section which stays one carries it.
  const kept = new Set([
    ...tableSeparators(context, pageHolders),
    ...pageHolders,
    ...(contentsHolder === null ? [] : [contentsHolder]),
    ...context.keptSections.ends.keys(),
  ]);
  const startsPage = pageStartsInSource(context);
  const placed: Placed = {
    placements: [],
    placementById: new Map(),
    titleOf: new Map(),
    mergedInto: new Map(),
    omitted: new Map(),
    pageStarts: new Set(),
    keptWithNext: new Set(),
    closingLines: new Set(),
    tabStops: new Map(),
    tabStopsOnly: new Set(),
    itemIndents: new Map(),
    alignments: new Map(),
    nestedIndents: new Map(),
    outlineLevels: new Map(),
  };
  /** The paragraph placed last at the top level; a table ends the run. */
  let lastPlaced: string | null = null;
  /** The paragraph in front of a list of bullets. */
  let lead: Placement | null = null;
  for (const [position, block] of topLevel.entries()) {
    if (block.kind === "table") {
      lastPlaced = null;
      lead = null;
      pushEach(placed.placements, cellPlacementsOf(context, block));
      continue;
    }
    const leftOut = leftOutOfSource(
      context,
      block,
      startsPage.has(block.id) || kept.has(block.id),
    );
    if (leftOut !== null) {
      placed.omitted.set(block.id, leftOut);
      continue;
    }
    const role = roleOf(context, block);
    if (role === null && isBlankParagraph(block) && !kept.has(block.id)) {
      placed.omitted.set(block.id, "empty");
      continue;
    }
    const head = proposalById.get(block.id)?.mergedIntoBlockId ?? null;
    if (
      head !== null &&
      lastPlaced === head &&
      joinsItsHeading(context, placed, { title: block, head, startsPage })
    ) {
      placed.mergedInto.set(block.id, head);
      placed.titleOf.set(head, block);
      continue;
    }
    const placement = placementOf(context, block, role ?? "body");
    if (head !== null) {
      // A title that could not join its heading is a heading line of its
      // own, without a number.
      placement.numbered = false;
      placement.level = null;
      placement.keptReason = null;
    }
    if (placement.pattern?.numFmt === "bullet") {
      hangBullet(context, placement, lead);
    } else if (
      !continuesBulletList(
        placement,
        placed.placements.at(-1),
        topLevel[position + 1],
      )
    ) {
      lead = placement;
    }
    placed.placements.push(placement);
    lastPlaced = block.id;
  }
  const holder = settledContentsHolder(
    context,
    placed,
    contentsHolder,
    pageHolders,
  );
  for (const placement of placed.placements) {
    placed.placementById.set(placement.block.id, placement);
  }
  placed.pageStarts = pageStartsOf(context, placed, pageHolders, holder);
  keepHeadingsWithBody(context, placed);
  // The paragraph that holds the contents' page start is no loose one.
  dropLoosePageStarts(
    context,
    placed,
    holder === null ? pageHolders : new Set([...pageHolders, holder]),
  );
  keepLinesWithBody(context, placed);
  keepClosingTogether(context, placed);
  nestDeeperItems(context, placed);
  indentContinuations(context, placed);
  setMarginLines(context, placed);
  // Behind the lines' own indents: a stop is placed from where each line
  // starts.
  alignPartyLines(context, placed);
  alignFrontLines(context, placed);
  listSourceContentsEntries(context, placed);
  setKeptContentsLines(context, placed);
  hangValuesAtTheirStop(context, placed);
  keepSignatureIndents(placed);
  keepSignatureTabStops(placed);
  return placed;
};

/** The most tab stops a plan gives one paragraph. */
const OWN_TAB_STOPS_MAX = 16;

/** A source's tab stops as a plan item states them; null when the plan
 *  cannot state one of them (a list's own stop) or there are too many. */
const planTabStopsOf = (
  stops: readonly DocxTabStop[] | undefined,
): TemplatePlanTabStop[] | null => {
  if (
    stops === undefined ||
    stops.length === 0 ||
    stops.length > OWN_TAB_STOPS_MAX ||
    stops.some(
      ({ alignment, position }) => alignment === "num" || position <= 0,
    )
  ) {
    return null;
  }
  return stops.map(({ position, alignment, leader }) =>
    alignment === "left" && leader === undefined
      ? position
      : {
          position,
          ...(alignment === "left" || alignment === "num" ? {} : { alignment }),
          ...(leader === undefined ? {} : { leader }),
        },
  );
};

/**
 * The stops every line of a block of labels and values has in the source,
 * where they are the same for all and the values start behind the widest
 * label (`first`); null otherwise.
 */
const sharedSourceStops = (
  { blockById }: Context,
  run: readonly LabelledLine[],
  first: number,
): TemplatePlanTabStop[] | null => {
  const keys = new Set(
    run.map(({ blockId }) => {
      const own = blockById.get(blockId)?.tabStops;
      // A line without stops of its own keys alike, listed empty or not.
      return own === undefined || own.length === 0 ? "" : JSON.stringify(own);
    }),
  );
  const [line] = run;
  const stops =
    keys.size === 1 && line !== undefined
      ? planTabStopsOf(blockById.get(line.blockId)?.tabStops)
      : null;
  const last = stops?.at(-1);
  const at = typeof last === "object" ? last.position : last;
  return at !== undefined && at >= first - LABEL_GAP ? stops : null;
};

/**
 * The lines of the signatures that lay out their columns by tabs keep the
 * source's tab stops, and only those: the template's style may set others.
 */
const keepSignatureTabStops = (placed: Placed): void => {
  for (const { role, block } of placed.placements) {
    const stops =
      role === "signature" &&
      block.numbering === null &&
      block.text.includes("\t")
        ? planTabStopsOf(block.tabStops)
        : null;
    if (stops !== null) {
      placed.tabStops.set(block.id, stops);
      placed.tabStopsOnly.add(block.id);
    }
  }
};

/**
 * The lines of the signatures keep the source's indents: their columns
 * (`Příkazce:⇥⇥⇥Příkazník:`, a date line set right under the second party)
 * are laid out by tabs from where each line starts.
 */
const keepSignatureIndents = (placed: Placed): void => {
  for (const { role, block } of placed.placements) {
    const indent = block.indent;
    // A list's item hangs from its list, not from the source's indent.
    if (
      role !== "signature" ||
      indent === undefined ||
      block.numbering !== null
    ) {
      continue;
    }
    const { left, firstLine } = indent;
    if (left === 0 && firstLine === 0) {
      continue;
    }
    placed.itemIndents.set(
      block.id,
      firstLine < 0
        ? { left, hanging: -firstLine }
        : { left, ...(firstLine === 0 ? {} : { firstLine }) },
    );
  }
};

/**
 * A line of a label, a tab and a value that the source hangs (its value
 * wraps under the value, `Příloha č. 1:⇥Mapový zákres …`) wraps under the
 * shared stop its value starts at, not under the indent the source had.
 */
const hangValuesAtTheirStop = (context: Context, placed: Placed): void => {
  for (const [blockId, stops] of placed.tabStops) {
    const last = stops.at(-1);
    const stop = typeof last === "object" ? last.position : last;
    const indent = placed.itemIndents.get(blockId);
    const hanging = indent?.hanging ?? 0;
    const sourceHangs =
      (context.blockById.get(blockId)?.indent?.firstLine ?? 0) < 0;
    if (stop === undefined || indent === undefined || !sourceHangs) {
      continue;
    }
    const start = (indent.left ?? 0) - hanging;
    if (hanging > 0 && stop > start) {
      placed.itemIndents.set(blockId, { left: stop, hanging: stop - start });
    }
  }
};

/**
 * Sets the lines of a source's contents that stay (the template has no
 * contents, or they are a part's own) in the template's style for their
 * level, so their page numbers stand at its leader tab. A level the
 * template has no style for takes its first level's style and the line's
 * own indent. Without such styles a line keeps its own indent. No rule for
 * running text applies to them.
 */
const setKeptContentsLines = (context: Context, placed: Placed): void => {
  const { index, profile } = context;
  const styles = profile.contentsLineStyles;
  for (const placement of placed.placements) {
    const { block } = placement;
    const name = block.styleName ?? "";
    const level = CONTENTS_LINE_STYLE.test(name)
      ? CONTENTS_LEVEL.exec(name)?.groups?.["level"]
      : undefined;
    if (!index.contentsBlockIds.has(block.id) || level === undefined) {
      continue;
    }
    const number = parseIntegerToken(level, { sign: "unsigned" }).unwrapOr(
      null,
    );
    const own = styles?.find((style) => style.level === number);
    const style = own ?? styles?.at(0);
    if (style !== undefined) {
      placement.styleId = style.styleId;
    }
    placed.tabStops.delete(block.id);
    placed.alignments.delete(block.id);
    const left = block.indent?.left ?? 0;
    if (own === undefined && left > 0) {
      const hanging = -(block.indent?.firstLine ?? 0);
      placed.itemIndents.set(
        block.id,
        hanging > 0 ? { left, hanging } : { left },
      );
    } else {
      placed.itemIndents.delete(block.id);
    }
  }
};

/** The longest paragraph a source contents entry may point to and still be
 *  listed: a heading's title, never a clause's text. */
const CONTENTS_ENTRY_MAX = 120;
/** A style for the lines of a table of contents (`toc 2`, `Obsah 3`). */
const CONTENTS_LINE_STYLE =
  /^(?:toc|obsah|verzeichnis|inhaltsverzeichnis|table of contents)[ \u00A0]?\d$/iu;
/** The level a contents line's style names (`toc 2`, `Obsah 3`). */
const CONTENTS_LEVEL = /(?<level>[1-9])\s*$/u;
/** The page number behind a contents line's leader tab. */
const CONTENTS_PAGE = /\t[ \u00A0]*[0-9ivxlcIVXLC]{1,6}[ \u00A0]*$/u;
const BLANKS = /[\s\u00A0]+/gu;
/** The text without the full stops and colons it ends in. */
const withoutTrailingStops = (text: string): string => {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "." || text[end - 1] === ":")) {
    end -= 1;
  }
  return text.slice(0, end);
};

/** A line's text as a contents entry and its heading compare: blanks one
 *  space, no page number, case and closing stops ignored. */
const contentsKey = (text: string): string =>
  withoutTrailingStops(
    text.replace(CONTENTS_PAGE, "").replace(BLANKS, " ").trim(),
  ).toLowerCase();

/**
 * Keeps the depth of the source's own contents. The template's contents
 * collect the styles their field names (articles, in a law firm's
 * template); a heading the source's contents list deeper (`I.1 Subject
 * matter`) is placed in a clause or body style the field does not take
 * and would drop out. Such a paragraph gets the outline level its entry
 * had, at most the deepest the field takes, and the field then takes
 * paragraphs' own levels too. Only a paragraph an entry names, short
 * enough to be a title and placed at the top level, gets one: no clause's
 * text enters the contents.
 */
const listSourceContentsEntries = (context: Context, placed: Placed): void => {
  const { profile, index, blockById, tableOf } = context;
  const depth = profile.contentsDepth;
  const collected = profile.contentsStyles;
  if (
    depth === undefined ||
    collected === undefined ||
    !keepsContents(context, placed)
  ) {
    return;
  }
  const entries = new Map<string, number>();
  for (const id of index.contentsBlockIds) {
    const block = blockById.get(id);
    const level = parseIntegerToken(
      CONTENTS_LEVEL.exec(block?.styleName ?? "")?.groups?.["level"] ?? "0",
      { sign: "unsigned" },
    ).unwrapOr(0);
    const key = block === undefined ? "" : contentsKey(block.text);
    if (level > 0 && key !== "" && !entries.has(key)) {
      entries.set(key, level);
    }
  }
  if (entries.size === 0) {
    return;
  }
  for (const { block, styleId, entry } of placed.placements) {
    const text = block.text.trim();
    if (
      index.contentsBlockIds.has(block.id) ||
      tableOf.has(block.id) ||
      (styleId !== null && collected.includes(styleId)) ||
      text === "" ||
      text.length > CONTENTS_ENTRY_MAX
    ) {
      continue;
    }
    const label = shownLabelOf(block);
    const keys = [
      contentsKey(text),
      ...(label === null ? [] : [contentsKey(`${label} ${text}`)]),
      ...(entry === null ? [] : [contentsKey(text.slice(entry.manualLength))]),
    ];
    const key = keys.find((candidate) => entries.has(candidate));
    const level = key === undefined ? undefined : entries.get(key);
    if (key === undefined || level === undefined) {
      continue;
    }
    entries.delete(key);
    placed.outlineLevels.set(block.id, Math.min(level, depth) - 1);
  }
};

const numberingOf = ({
  numbered,
  level,
  restartFrom,
  group,
  sourceList,
}: Placement): TemplatePlanNumbering | null => {
  if (numbered && sourceList !== null) {
    return {
      numId: "new",
      ilvl: sourceList.ilvl,
      sourceNumId: sourceList.numId,
    };
  }
  return numbered && level !== null
    ? {
        numId: level.numId,
        ilvl: level.ilvl,
        ...(restartFrom === null ? {} : { restartFrom }),
        ...(group === null ? {} : { group }),
      }
    : null;
};

/** The automatic label a block shows, or null when it shows none. */
const shownLabelOf = ({ label }: DocxBlock): string | null => {
  const shown = (label ?? "").trim();
  return shown === "" ? null : shown;
};

/** An automatic label is never dropped: where no list prints it, it is
 *  written as text. */
const asTextOf = (
  block: DocxBlock,
  numbering: TemplatePlanNumbering | null,
): { labelAsText?: true } =>
  numbering === null && shownLabelOf(block) !== null
    ? { labelAsText: true }
    : {};

const NO_PAGE_MARKS: ReadonlySet<string> = new Set();
/** How many paragraphs with text on either side of one are looked at for
 *  the words of a signature: the one right above and the one right below. */
const SIGNATURE_REACH = 1;

/**
 * Whether a paragraph holds nothing but drawn marks fixed to the page. One
 * that starts a page or ends a section holds that too: it stays, without
 * its marks, so the page still starts where the source starts it.
 */
const holdsOnlyPageMarks = (block: DocxBlock): boolean =>
  block.kind === "paragraph" &&
  block.text.trim() === "" &&
  printedLabel(block) === null &&
  block.pageShapes !== undefined &&
  block.inlineObjects === block.pageShapes &&
  // A number a field counts is in no text and is content of its own.
  (block.selfNumbers === undefined || block.selfNumbers.length === 0) &&
  (block.pageBreaks ?? 0) === 0 &&
  block.pageBreakBefore !== true &&
  block.endsSection !== true;

/**
 * The paragraphs that are written without their drawn marks fixed to the
 * page, and the note of each. Such a mark (a dot, a rule, a line a
 * conversion from a fixed layout left behind) was placed by the source's
 * page; set anew, the text stands elsewhere and the mark over it. A mark in
 * or next to the words of a signature stays: it may be the line to sign on,
 * and one mark out of place is the lesser harm.
 */
const pageMarksToDrop = ({ blocks, items }: Context): Set<string> => {
  const dropped = new Set<string>();
  const hasText = (block: DocxBlock | undefined): block is DocxBlock =>
    block?.kind === "paragraph" && block.text.trim() !== "";
  /** The paragraphs with text nearest to a place, going one way. */
  const nearest = (from: number, step: 1 | -1): DocxBlock[] => {
    const found: DocxBlock[] = [];
    for (
      let at = from;
      at >= 0 && at < blocks.length && found.length < SIGNATURE_REACH;
      at += step
    ) {
      const block = blocks[at];
      if (hasText(block)) {
        found.push(block);
      }
    }
    return found;
  };
  for (const [position, block] of blocks.entries()) {
    const marks = block.pageShapes;
    if (block.kind !== "paragraph" || marks === undefined) {
      continue;
    }
    const around = [
      block,
      ...nearest(position - 1, -1),
      ...nearest(position + 1, 1),
    ];
    if (around.some(({ text }) => isSignatureLine(text))) {
      items.push({ kind: "pageMarksKept", blockId: block.id, marks });
      continue;
    }
    dropped.add(block.id);
    const [near] = hasText(block) ? [] : nearest(position + 1, 1);
    items.push({
      kind: "pageMarksDropped",
      blockId: block.id,
      marks,
      ...(near === undefined ? {} : { nearBlockId: near.id }),
    });
  }
  return dropped;
};

/**
 * Whether a paragraph goes with the page marks it holds: it holds nothing
 * else and nothing `holds` it in place (a page the source starts in front
 * of it, a section or a table it is kept for). Its note then says so.
 */
const goesWithPageMarks = (
  context: Context,
  block: DocxBlock,
  holds: boolean,
): boolean => {
  if (holds || !context.pageMarks.has(block.id) || !holdsOnlyPageMarks(block)) {
    return false;
  }
  for (const item of context.items) {
    if (item.kind === "pageMarksDropped" && item.blockId === block.id) {
      item.paragraphOmitted = true;
    }
  }
  return true;
};

/**
 * What a plan does with its source's tracked changes: a manifest read in one
 * view gives a plan for that view; one read with the changes kept, a plan
 * that keeps them.
 */
const trackedChoiceOf = ({
  trackedChangesResolved,
  trackedChangesKept,
}: DocxBlockManifest): Pick<TemplatePlan, "trackedChanges"> => {
  if (trackedChangesKept !== undefined) {
    return { trackedChanges: "keep" };
  }
  return trackedChangesResolved === undefined
    ? {}
    : { trackedChanges: trackedChangesResolved.view };
};

/** Opens the note with what became of the source's tracked changes. */
const noteTrackedChanges = (
  { items, blockById }: Context,
  { omitted }: Placed,
  { trackedChangesResolved, trackedChangesKept }: DocxBlockManifest,
  stated: boolean,
): void => {
  if (trackedChangesResolved !== undefined) {
    items.unshift({
      kind: "trackedChangesResolved",
      stated,
      ...trackedChangesResolved,
    });
  }
  if (trackedChangesKept !== undefined) {
    let notCarried = 0;
    for (const blockId of omitted.keys()) {
      notCarried += blockById.get(blockId)?.revisions?.length ?? 0;
    }
    items.unshift({
      kind: "trackedChangesKept",
      notCarried,
      ...trackedChangesKept,
    });
  }
};

/**
 * Why a typed label stays text whatever list the template has: the engine
 * strips only what it recognises as a label, and a label somebody changed is
 * kept with its change (stripped, the change would go with it). Null when
 * the label can be stripped.
 */
const typedLabelKept = (
  block: DocxBlock,
  entry: LabelEntry,
  sourceLabel: string,
): LabelKeptReason | null => {
  if (entry.origin !== "manual") {
    return null;
  }
  if (!isStrippableLabel(sourceLabel, block.text)) {
    return "notStrippable";
  }
  const lead = block.text.length - block.text.trimStart().length;
  return changeStartsBefore(
    block,
    Math.max(entry.manualLength, lead + entry.shape.length),
  )
    ? "trackedChange"
    : null;
};

/** Whether a kept tracked change of `block` begins in its first `length`
 *  characters: in a label that long. */
const changeStartsBefore = (block: DocxBlock, length: number): boolean =>
  block.revisions?.some(({ start }) => start < length) === true;

/** Whether a kept tracked change of `block` lies in `start` to `end` or
 *  touches it. A deletion is one offset, so it touches what it borders. */
const touchesChange = (
  block: DocxBlock | undefined,
  start: number,
  end: number,
): boolean =>
  block?.revisions?.some(
    (revision) => revision.start <= end && revision.end >= start,
  ) === true;

/** The numbers of a manifest that keeps its tracked changes, as they are
 *  with the changes rejected; null for a manifest that keeps none. */
const rejectedNumbersOf = (
  manifest: DocxBlockManifest,
  rejectedView: DocxBlockManifest | undefined,
): ReadonlyMap<string, string> | null =>
  manifest.trackedChangesKept === undefined
    ? null
    : numbersWhenRejected(manifest.blocks, rejectedView?.blocks ?? NO_BLOCKS);

/**
 * Whether a field to `targetBlockId` would show another number with the
 * kept tracked changes rejected than the citation prints: the target's
 * number differs there, or the target is not there, or the two readings
 * could not be held against each other.
 */
const renumberedWhenRejected = (
  { rejectedNumbers, blockById }: Context,
  targetBlockId: string,
): boolean => {
  if (rejectedNumbers === null) {
    return false;
  }
  const target = blockById.get(targetBlockId);
  return (
    target === undefined ||
    rejectedNumbers.get(targetBlockId) !== numberShown(target)
  );
};

/** Whether the paragraph's own mark is one somebody inserted. */
const endsInInsertedMark = (block: DocxBlock | undefined): boolean =>
  block?.revisions?.some(
    ({ kind, paragraphMark }) => kind === "insertion" && paragraphMark === true,
  ) === true;

const stripOf = ({
  numbered,
  entry,
  sourceLabel,
}: Placement): { stripLabel?: string } =>
  numbered && entry?.origin === "manual" && sourceLabel !== null
    ? { stripLabel: sourceLabel }
    : {};

/** A line break right behind a label, with the blank in front of it. */
const BREAK_BEHIND_LABEL = /^[ \t\u00A0]*\n/u;

/**
 * Whether a heading's line break behind its number goes with the stripped
 * number: the template sets number and title on one line, and the template
 * wins over the author's break.
 */
const dropsLabelBreak = (
  profile: TemplateProfile,
  placement: Placement,
): boolean => {
  const { role, block, entry } = placement;
  const join =
    role === "annexHeading" ? profile.headings.annex : profile.headings.article;
  return (
    (role === "articleHeading" || role === "annexHeading") &&
    join === "sameLine" &&
    stripOf(placement).stripLabel !== undefined &&
    BREAK_BEHIND_LABEL.test(block.text.slice(entry?.manualLength ?? 0))
  );
};

/**
 * Whether the document breaks its headings after the number, where the
 * template leaves that to the document: a heading split over two
 * paragraphs then joins the way the document's other headings read. Where
 * the template's sample heading sets number and title on one line, every
 * heading does.
 */
const breaksHeadings = (
  { headings: { article } }: TemplateProfile,
  { placements, titleOf }: Placed,
): boolean => {
  if (article === "sameLine") {
    return false;
  }
  const headings = placements.filter(
    ({ role, entry }) => role === "articleHeading" && entry !== null,
  );
  const broken = headings.filter(({ block, entry }) =>
    block.text.slice(entry?.manualLength ?? 0).startsWith("\n"),
  ).length;
  return broken > headings.length - broken - titleOf.size;
};

/**
 * Settles the heading level for headings that break after the number.
 *
 * Where the document writes its headings so, a tab after the number would
 * push the title's line off the heading's alignment; a space still parts the
 * number from a title on the same line.
 *
 * A centred heading is centred between its indents. The left and hanging
 * indent of its level, made for a number that stands in the margin, move
 * every line after a break off the first line's centre, so the level gets
 * none as soon as one of its headings holds a break.
 */
const settleBrokenHeadings = (
  { profile }: Context,
  { placements, titleOf }: Placed,
  patches: TemplatePlanNumberingPatch[],
  breaks: boolean,
): void => {
  const heading = profile.roles.articleHeading;
  const level = heading?.numbering ?? null;
  if (heading === null || level === null) {
    return;
  }
  // Only paragraphs set as headings are centred.
  const onLevel = placements.filter(
    (placement) =>
      placement.numbered &&
      placement.level === level &&
      placement.styleId === heading.styleId,
  );
  const { left, hanging } = level.indent;
  const offCentre =
    heading.alignment === "center" &&
    ((left !== null && left !== 0) || (hanging !== null && hanging !== 0)) &&
    onLevel.some(
      (placement) =>
        // A break that goes with the stripped number breaks nothing.
        placement.block.text
          .slice(placement.entry?.manualLength ?? 0)
          .replace(
            dropsLabelBreak(profile, placement) ? BREAK_BEHIND_LABEL : /^$/u,
            "",
          )
          .includes("\n") ||
        (breaks && titleOf.has(placement.block.id)),
    );
  if (onLevel.length === 0 || (!breaks && !offCentre)) {
    return;
  }
  const patch = patches.find(
    ({ abstractNumId, ilvl }) =>
      abstractNumId === level.abstractNumId && ilvl === level.ilvl,
  );
  const settled: TemplatePlanNumberingPatch = {
    ...(patch ?? { abstractNumId: level.abstractNumId, ilvl: level.ilvl }),
    ...(breaks ? { suff: "space" } : {}),
    ...(offCentre ? { indent: { left: 0, hanging: 0 } } : {}),
  };
  if (patch === undefined) {
    patches.push(settled);
  } else {
    patches.splice(patches.indexOf(patch), 1, settled);
  }
};

/**
 * The style of a cell paragraph. A line of the parties laid out in a table
 * has its place by its cell: the indent the template gives such a line on
 * the page would only narrow the column, so it takes the plain text style.
 */
const cellStyleOf = (
  { profile }: Context,
  { role, styleId }: Placement,
): string | null =>
  role === "party" ? (profile.roles.body?.styleId ?? styleId) : styleId;

/**
 * The sides a cell paragraph sets tight by hand: no space in front of it,
 * none behind it, or neither. Only a side it states as none is kept; any
 * other measure is the template's to give.
 */
const setTightOf = ({
  spacing,
}: DocxBlock): TemplatePlanSpacing | undefined => {
  const tight: TemplatePlanSpacing = {
    ...(spacing?.before === 0 ? { before: 0 } : {}),
    ...(spacing?.after === 0 ? { after: 0 } : {}),
  };
  return Object.keys(tight).length === 0 ? undefined : tight;
};

/**
 * The spacing a cell paragraph has through its style or the document's
 * defaults, where the template would give it its body text's instead: the
 * sides it sets tight, and how close its lines stand. Such a paragraph,
 * placed with its table in no style of the template, keeps them.
 */
const looseSpacingOf = (
  { spacingInEffect = {} }: DocxBlock,
  byHand: TemplatePlanSpacing | undefined,
): TemplatePlanSpacing | undefined => {
  const { before, after, line, lineRule = "auto" } = spacingInEffect;
  const spacing: TemplatePlanSpacing = {
    ...(before === 0 ? { before: 0 } : {}),
    ...(after === 0 ? { after: 0 } : {}),
    ...byHand,
    ...(line === undefined ? {} : { line, lineRule }),
  };
  return Object.keys(spacing).length === 0 ? undefined : spacing;
};

/**
 * A cell paragraph the source sets at the left, placed in the template's
 * body text where that justifies every line: it stays at the left, as a
 * table's text is set. Undefined where the template does not justify, or
 * the source does.
 */
const leftOf = (
  { profile }: Context,
  { alignment }: DocxBlock,
): TemplatePlanAlignment | undefined =>
  JUSTIFIED.has(profile.defaultAlignment ?? "") &&
  !JUSTIFIED.has(alignment ?? "")
    ? "left"
    : undefined;

/** The indent a cell paragraph sets its text in by, where it sets one. */
const cellIndentOf = ({ indent }: DocxBlock): TemplatePlanIndent | undefined =>
  indent === undefined || (indent.left <= 0 && indent.firstLine === 0)
    ? undefined
    : {
        left: indent.left,
        ...(indent.firstLine < 0
          ? { hanging: -indent.firstLine }
          : { firstLine: indent.firstLine }),
      };

/** The roles of cell paragraphs that are lines of text laid out by their
 *  table: where the source centres one or sets it at the right, it stays. */
const CELL_TEXT_ROLES: ReadonlySet<HouseStyleRole> = new Set([
  "party",
  "body",
  "continuation",
  "signature",
]);

/**
 * A cell paragraph placed with its table, not read as any role: it takes the
 * style the template writes its tables in. It joins no list of the
 * template; a number it shows goes with it as text. Undefined when it needs
 * nothing of its own.
 */
/** The cell paragraphs placed with their tables only, read as no role. */
const looseCellsOf = (
  context: Context,
  { placementById }: Placed,
): DocxBlock[] =>
  context.topLevel
    .filter(({ kind }) => kind === "table")
    .flatMap((table) => insideOf(table, context.blockById))
    .filter(
      (inner) => inner.kind === "paragraph" && !placementById.has(inner.id),
    );

/** The numbering of a cell paragraph read as no role whose list the output
 *  keeps as the source's own; null for any other. */
const looseNumberingOf = (
  { sourceLists }: Context,
  { numbering }: DocxBlock,
): TemplatePlanNumbering | null =>
  numbering !== null && sourceLists.has(numbering.abstractNumId)
    ? { numId: "new", ilvl: numbering.ilvl, sourceNumId: numbering.numId }
    : null;

const looseCellOf = (
  context: Context,
  inner: DocxBlock,
  /** Whether the paragraph's cell holds a provision placed in the
   *  template's styles: the paragraph is its follow-on text. */
  followsProvision: boolean,
): TemplatePlanNestedParagraph | undefined => {
  const styleId = context.profile.tableText?.styleId;
  // Without a table style, the follow-on text of a provision set in a cell
  // takes the template's body text, as the provision above it takes its
  // style: one size of text in the cell, not the template's bare default.
  const textStyle =
    styleId ??
    (followsProvision && inner.text.trim() !== ""
      ? context.profile.roles.body?.styleId
      : undefined);
  const kept = looseNumberingOf(context, inner);
  const labelled = kept === null && shownLabelOf(inner) !== null;
  // Where its text stands in the cell is the table's own layout: a centred
  // row that heads a group, an amount at the right.
  const alignment =
    inner.text.trim() === ""
      ? undefined
      : (setApartOf(inner) ??
        (styleId === undefined ? leftOf(context, inner) : undefined));
  // Without a table style of the template the paragraph takes the
  // template's body text, whose indent knows nothing of the cell: where the
  // source moves the text in (an item whose mark was drawn by hand), it
  // stays.
  const indent =
    styleId === undefined && !labelled ? cellIndentOf(inner) : undefined;
  // So is how close its rows stand: a row set tight by hand (a swatch of a
  // legend, a line of a dense table) would grow by the spacing of the
  // template's text style.
  const spacing =
    styleId === undefined
      ? looseSpacingOf(inner, setTightOf(inner))
      : setTightOf(inner);
  // Marks of the source's page it holds are written without it.
  const marked = context.pageMarks.has(inner.id);
  if (
    textStyle === undefined &&
    !labelled &&
    kept === null &&
    alignment === undefined &&
    spacing === undefined &&
    indent === undefined &&
    !marked
  ) {
    return undefined;
  }
  return {
    blockId: inner.id,
    ...(textStyle === undefined ? {} : { styleId: textStyle }),
    ...(labelled ? { numbering: null, labelAsText: true } : {}),
    ...(kept === null ? {} : { numbering: kept }),
    ...(alignment === undefined ? {} : { alignment }),
    ...(indent === undefined ? {} : { indent }),
    ...(spacing === undefined ? {} : { spacing }),
    ...(marked ? { dropPageShapes: true } : {}),
  };
};

/**
 * Where a placed cell paragraph stands in its cell. A line of text keeps its
 * place whether it was read as a party's line or not, and the rows the
 * source sets tight stay tight. An item a list of the template numbers (a
 * letter of a definition, a bullet) keeps the indent and spacing the source
 * gives it in the cell: the template's levels are set for the page's width
 * and its body's rhythm, not for a column. Not in a document whose body
 * runs in parallel columns.
 */
const placedCellLookOf = (
  placement: Placement,
  inner: DocxBlock,
  numbering: TemplatePlanNumbering | null | undefined,
  { parallel }: { parallel: boolean },
): Pick<TemplatePlanNestedParagraph, "alignment" | "spacing" | "indent"> => {
  // In a document set in parallel columns (two languages side by side) the
  // columns are its body, and the body takes the template's look.
  const listed =
    !parallel &&
    numbering !== null &&
    numbering !== undefined &&
    (!CELL_TEXT_ROLES.has(placement.role) ||
      placement.pattern?.numFmt === "bullet");
  if (CELL_TEXT_ROLES.has(placement.role) && !listed) {
    const alignment = inner.text.trim() === "" ? undefined : setApartOf(inner);
    const spacing = setTightOf(inner);
    return {
      ...(alignment === undefined ? {} : { alignment }),
      ...(spacing === undefined ? {} : { spacing }),
    };
  }
  if (!listed) {
    return {};
  }
  const indent = cellIndentOf(inner);
  const spacing = spacingInEffectOf(inner);
  return {
    ...(indent === undefined ? {} : { indent }),
    ...(spacing === undefined ? {} : { spacing }),
  };
};

/** The spacing the source gives a paragraph through its own setting, its
 *  style or the defaults: every side it measures, and its line spacing. */
const spacingInEffectOf = ({
  spacingInEffect,
}: DocxBlock): TemplatePlanSpacing | undefined => {
  if (spacingInEffect === undefined) {
    return undefined;
  }
  const { before, after, line, lineRule = "auto" } = spacingInEffect;
  const spacing: TemplatePlanSpacing = {
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...(line === undefined ? {} : { line, lineRule }),
  };
  return Object.keys(spacing).length === 0 ? undefined : spacing;
};

const tableItem = (
  context: Context,
  { placementById }: Placed,
  table: DocxBlock,
): TemplatePlanSourceItem => {
  const { blockById } = context;
  const nested: TemplatePlanNestedParagraph[] = [];
  const inside = insideOf(table, blockById);
  // A provision placed in one of the template's styles.
  const styledProvision = (id: string): boolean => {
    const placement = placementById.get(id);
    return (
      placement !== undefined &&
      PROVISION_ROLES.has(placement.role) &&
      cellStyleOf(context, placement) !== null
    );
  };
  // The cells, of the table and of the tables inside it, that hold one.
  const withProvision = new Set<string>();
  for (const holder of [table, ...inside]) {
    for (const { blockIds } of holder.cells ?? NO_CELLS) {
      if (blockIds.some(styledProvision)) {
        for (const id of blockIds) {
          withProvision.add(id);
        }
      }
    }
  }
  for (const inner of inside) {
    const placement = placementById.get(inner.id);
    if (placement !== undefined) {
      const numbering = numberingOf(placement);
      const styleId = cellStyleOf(context, placement);
      nested.push({
        blockId: inner.id,
        ...(styleId === null ? {} : { styleId }),
        numbering,
        ...stripOf(placement),
        ...asTextOf(inner, numbering),
        ...placedCellLookOf(placement, inner, numbering, {
          parallel:
            (context.index.entryByBlockId.get(inner.id)?.column ?? null) !==
            null,
        }),
        ...(context.pageMarks.has(inner.id) ? { dropPageShapes: true } : {}),
      });
    } else if (inner.kind === "paragraph") {
      const loose = looseCellOf(context, inner, withProvision.has(inner.id));
      if (loose !== undefined) {
        nested.push(loose);
      }
    }
  }
  const width = context.keptSections.tableWidths?.get(table.id);
  return {
    kind: "source",
    blockId: table.id,
    hash: table.hash,
    ...(width === undefined ? {} : { width }),
    ...(nested.length === 0 ? {} : { nested }),
  };
};

type ParagraphItemOptions = {
  context: Context;
  placement: Placement;
  title: DocxBlock | undefined;
  breaks: boolean;
  /** Whether the paragraph starts a page. */
  pageStart: boolean;
  /** Whether the paragraph stays on the page of the one after it. */
  keepNext: boolean;
  /** The tab stops the paragraph gets of its own. */
  tabStops: readonly TemplatePlanTabStop[] | undefined;
  /** Whether they are its only ones. */
  tabStopsOnly: boolean;
  /** The indent of the paragraph under the item it continues. */
  itemIndent: TemplatePlanIndent | undefined;
  /** The alignment the paragraph keeps from the source. */
  alignment: TemplatePlanAlignment | undefined;
  /** The indent that keeps a numbered item deeper than its parent. */
  nestedIndent: TemplatePlanIndent | undefined;
  /** The outline level that lists the paragraph in the contents. */
  outlineLevel: number | undefined;
  /** The section the paragraph is the last of, when it stays a section. */
  endsSection: TemplatePlanSection | undefined;
};

/**
 * Whether a paragraph's runs show the source's emphasis over the style it
 * takes: a party's line with bold text. The source sets a party's name
 * apart in bold from its address and number, or the whole line; the
 * template's party style would make all of it bold or none of it.
 */
const showsSourceEmphasis = ({ role, block }: Placement): boolean =>
  role === "party" && block.bold !== undefined;

/**
 * The indent a paragraph states for itself. A number no list of the
 * template prints (text in front of the paragraph, or the source's own
 * list) hangs as the template's would; one a list prints left of the item
 * it belongs to hangs in from that item. A paragraph under an item stands
 * under its text; running text that opens with a label hangs it.
 */
const paragraphIndentOf = (
  context: Context,
  placement: Placement,
  {
    numbering,
    nestedIndent,
    itemIndent,
    tabStops,
  }: {
    numbering: TemplatePlanSourceItem["numbering"];
    nestedIndent: TemplatePlanIndent | undefined;
    itemIndent: TemplatePlanIndent | undefined;
    tabStops: readonly TemplatePlanTabStop[] | undefined;
  },
): TemplatePlanIndent | null => {
  const hang =
    numbering === null || placement.sourceList !== null
      ? hangOf(context, placement)
      : (nestedIndent ?? null);
  if (hang !== null) {
    return hang;
  }
  if (itemIndent !== undefined) {
    return itemIndent;
  }
  return numbering === null && tabStops === undefined
    ? typedLabelHangOf(context, placement)
    : null;
};

/** A paragraph's item and, for a split heading, its title's bare item. */
const paragraphItems = ({
  context,
  placement,
  title,
  breaks,
  pageStart,
  keepNext,
  tabStops,
  tabStopsOnly,
  itemIndent,
  alignment,
  endsSection,
  nestedIndent,
  outlineLevel,
}: ParagraphItemOptions): TemplatePlanSourceItem[] => {
  const { profile } = context;
  const { block } = placement;
  const stripped = stripOf(placement);
  const sampleJoin =
    placement.role === "annexHeading"
      ? profile.headings.annex
      : profile.headings.article;
  // A heading that is all label leaves nothing to put a break after.
  const allLabel =
    stripped.stripLabel !== undefined &&
    block.text.trim().length === stripped.stripLabel.length;
  let mergeNext: TemplatePlanSourceItem["mergeNext"] = "lineBreak";
  if (sampleJoin === "sameLine" && !breaks) {
    mergeNext = allLabel ? "none" : "space";
  }
  const numbering = numberingOf(placement);
  const indent = paragraphIndentOf(context, placement, {
    numbering,
    nestedIndent,
    itemIndent,
    tabStops,
  });
  const item: TemplatePlanSourceItem = {
    kind: "source",
    blockId: block.id,
    hash: block.hash,
    ...(placement.styleId === null ? {} : { styleId: placement.styleId }),
    numbering,
    ...stripped,
    ...(dropsLabelBreak(profile, placement) ? { stripLabelBreak: true } : {}),
    ...asTextOf(block, numbering),
    ...(context.pageMarks.has(block.id) ? { dropPageShapes: true } : {}),
    ...(title === undefined ? {} : { mergeNext }),
    ...(pageStart ? { pageBreakBefore: true } : {}),
    ...(endsSection === undefined ? {} : { endsSection }),
    ...(keepNext ? { keepNext: true } : {}),
    ...(indent === null ? {} : { indent }),
    ...(tabStops === undefined ? {} : { tabStops: [...tabStops] }),
    ...(tabStops !== undefined && tabStopsOnly ? { tabStopsOnly: true } : {}),
    ...(alignment === undefined ? {} : { alignment }),
    ...(outlineLevel === undefined ? {} : { outlineLevel }),
    ...(showsSourceEmphasis(placement) ? { emphasis: "source" } : {}),
  };
  return title === undefined
    ? [item]
    : [
        item,
        {
          kind: "source",
          blockId: title.id,
          hash: title.hash,
          ...asTextOf(title, null),
          ...(context.pageMarks.has(title.id) ? { dropPageShapes: true } : {}),
        },
      ];
};

type Body = {
  body: TemplatePlan["body"];
  /** Paragraphs placed, joined titles and placed cells included. */
  placedCount: number;
  contentsKept: boolean;
};

/**
 * Whether the template's contents field would list a heading of the
 * document: a paragraph with text is placed in a style the field collects
 * from. True when the profile does not say what the field collects.
 */
const contentsCollect = (
  { contentsStyles }: TemplateProfile,
  { placements }: Placed,
): boolean =>
  contentsStyles === undefined ||
  placements.some(
    ({ styleId, block }) =>
      styleId !== null &&
      contentsStyles.includes(styleId) &&
      block.text.trim() !== "",
  );

/** Whether the plan keeps the template's contents: the template has them,
 *  the document has an article to stand in front of, and their field
 *  would list one of its headings. */
const keepsContents = (context: Context, placed: Placed): boolean =>
  wantsContents(context, placed) && contentsCollect(context.profile, placed);

/** Whether the template has contents and the document an article of its
 *  own (not one inside a table) for them to stand in front of. */
const wantsContents = (
  { profile, topLevel }: Context,
  { placements }: Placed,
): boolean => {
  const own = new Set(topLevel.map(({ id }) => id));
  return (
    profile.regions.contents.length > 0 &&
    placements.some(
      ({ role, block }) => role === "articleHeading" && own.has(block.id),
    )
  );
};

const buildBody = (context: Context, placed: Placed, breaks: boolean): Body => {
  const { topLevel, profile, items } = context;
  const { placementById, titleOf, mergedInto, omitted } = placed;
  const body: TemplatePlan["body"] = [];
  const { keepBefore, contents } = profile.regions;
  if (keepBefore.length > 0) {
    body.push({ kind: "template", templateBlockIds: keepBefore });
    items.push({
      kind: "templateBlocksKept",
      region: "keepBefore",
      blockIds: keepBefore,
    });
    for (const slot of context.headerFill?.slots ?? NO_SLOTS) {
      body.push({ kind: "slot", ...slot });
    }
    if (context.headerFill !== null) {
      const { filled, left, fields } = context.headerFill;
      if (profile.header !== undefined) {
        items.push({ kind: "letterheadFilled", filled, left });
      }
      if (fields !== null) {
        items.push({ kind: "headerFieldsFilled", ...fields });
      }
    }
  }
  // A heading without a number heads what follows it: the preamble's
  // heading opens the body with its recitals.
  const opensBody = (role: HouseStyleRole): boolean =>
    role === "articleHeading" ||
    role === "recital" ||
    role === "heading" ||
    CLAUSE_ROLES.some((clause) => clause === role);
  // The table of contents stands where the source's stood; a source
  // without one has it where the template has it: after the front matter,
  // in front of the first recital or article.
  const wanted = wantsContents(context, placed);
  let contentsPending = wanted && contentsCollect(profile, placed);
  if (wanted && !contentsPending) {
    items.push({ kind: "contentsNotKept", reason: "noHeadingCollected" });
  }
  let contentsKept = false;
  // Where the source has contents the plan leaves out, the template's
  // stand there and nowhere else.
  const standsAtSourceContents = topLevel.some(
    ({ id }) => omitted.get(id) === "sourceToc",
  );
  // The source's own caption over its contents, which give way to the
  // template's: where its words are others than the template's, they head
  // the template's contents (a document in English keeps "Contents", not
  // "Obsah"). The same word keeps the template's paragraph as it is.
  const caption = profile.contentsCaption;
  const sourceCaption = topLevel.find(
    ({ id, text }) =>
      omitted.get(id) === "sourceToc" &&
      CONTENTS_CAPTION.test(text.trim()) &&
      caption !== undefined &&
      text.trim().toLocaleLowerCase() !== caption.text.toLocaleLowerCase(),
  );
  const captionAt =
    caption === undefined ? -1 : contents.indexOf(caption.blockId);
  const keepContents = (): void => {
    contentsPending = false;
    contentsKept = true;
    if (sourceCaption !== undefined && captionAt !== -1) {
      omitted.delete(sourceCaption.id);
      const before = contents.slice(0, captionAt);
      const after = contents.slice(captionAt + 1);
      if (before.length > 0) {
        body.push({ kind: "template", templateBlockIds: before });
      }
      body.push({
        kind: "slot",
        templateBlockId: contents[captionAt] ?? "",
        sourceBlockIds: [sourceCaption.id],
      });
      if (after.length > 0) {
        body.push({ kind: "template", templateBlockIds: after });
      }
    } else {
      body.push({ kind: "template", templateBlockIds: contents });
    }
    items.push({
      kind: "templateBlocksKept",
      region: "contents",
      blockIds: contents,
    });
  };
  let placedCount = 0;
  for (const block of topLevel) {
    // The template's contents stand where the source's stood.
    if (contentsPending && omitted.get(block.id) === "sourceToc") {
      keepContents();
    }
    if (mergedInto.has(block.id) || omitted.has(block.id)) {
      continue;
    }
    if (block.kind === "table") {
      const item = tableItem(context, placed, block);
      placedCount += (item.nested ?? NO_NESTED).filter(({ blockId }) =>
        placementById.has(blockId),
      ).length;
      body.push(item);
      continue;
    }
    const placement = placementById.get(block.id);
    if (placement === undefined) {
      continue;
    }
    if (
      contentsPending &&
      !standsAtSourceContents &&
      opensBody(placement.role)
    ) {
      keepContents();
    }
    const paragraph = paragraphItems({
      context,
      placement,
      title: titleOf.get(block.id),
      breaks,
      pageStart: placed.pageStarts.has(block.id),
      keepNext:
        placed.keptWithNext.has(block.id) || placed.closingLines.has(block.id),
      tabStops: placed.tabStops.get(block.id),
      tabStopsOnly: placed.tabStopsOnly.has(block.id),
      itemIndent: placed.itemIndents.get(block.id),
      alignment: placed.alignments.get(block.id),
      endsSection: context.keptSections.ends.get(block.id),
      nestedIndent: placed.nestedIndents.get(block.id),
      outlineLevel: placed.outlineLevels.get(block.id),
    });
    placedCount += paragraph.length;
    pushEach(body, paragraph);
  }
  return { body, placedCount, contentsKept };
};

type HeaderField = "addressee" | "date" | "reference";

const NO_SLOTS: HeaderFill["slots"] = [];
const NO_BLOCKS: readonly DocxBlock[] = [];
const NO_LINES: readonly string[] = [];

type HeaderFill = {
  slots: {
    templateBlockId: string;
    sourceBlockIds: string[];
    dropLead?: { text: string; shownByTemplateBlockId: string };
  }[];
  /** The fields of a header of names and values, as filled and as left. */
  fields: {
    filled: { field: HeadField; from: string; to: string }[];
    left: HeadField[];
  } | null;
  /** Sample lines of the addressee the letter has no line for. */
  emptied: string[];
  filled: HeaderField[];
  /** Cells of the letterhead the letter states nothing for: they keep the
   *  template's sample text. */
  left: HeaderField[];
};

/**
 * Puts the head of a letter into the letterhead the template keeps: each
 * line of the addressee into a sample line, further lines into the last
 * one, the date and the reference into their paragraphs. Sample lines of
 * the addressee the letter does not need are emptied. A cell the letter
 * states nothing for keeps the template's sample and is named in the note.
 * Null when the template keeps no letterhead or the document is no letter.
 */
const fillHeader = ({
  profile,
  topLevel,
  blockById,
}: Context): HeaderFill | null => {
  const { header } = profile;
  if (header === undefined) {
    return null;
  }
  const read = readLetterHead(topLevel);
  // A line whose paragraph mark is a tracked change the output keeps is a
  // paragraph of its own and fills no cell. A head that holds one stays in
  // the body whole, and every cell is left as the template has it.
  const marked = (blockId: string | null): boolean =>
    blockId !== null &&
    blockById
      .get(blockId)
      ?.revisions?.some(({ paragraphMark }) => paragraphMark === true) === true;
  const head =
    read !== null && [...read.addressee, read.date, read.reference].some(marked)
      ? null
      : read;
  const fill: HeaderFill = {
    slots: [],
    fields: null,
    emptied: [],
    filled: [],
    left: [],
  };
  const cells = header.addressee;
  const lines = head?.addressee ?? NO_LINES;
  if (cells.length > 0 && lines.length > 0) {
    for (const [position, templateBlockId] of cells.entries()) {
      const last = position === cells.length - 1;
      const sourceBlockIds = last
        ? lines.slice(position)
        : lines.slice(position, position + 1);
      if (sourceBlockIds.length === 0) {
        fill.emptied.push(templateBlockId);
      } else {
        fill.slots.push({ templateBlockId, sourceBlockIds });
      }
    }
    fill.filled.push("addressee");
  } else if (cells.length > 0) {
    fill.left.push("addressee");
  }
  for (const field of ["date", "reference"] as const) {
    const templateBlockId = header[field];
    const line = head?.[field] ?? null;
    if (templateBlockId === null) {
      continue;
    }
    if (line === null) {
      fill.left.push(field);
    } else {
      fill.slots.push({ templateBlockId, sourceBlockIds: [line] });
      fill.filled.push(field);
    }
  }
  return fill;
};

/**
 * Puts the document's own lines for the fields of a kept header (`To:`,
 * `From:`, `Date:`, `Re:`) into the empty cells beside the template's names
 * of those fields. A line gives its value; its own name of the field is
 * dropped for the template's, which may be another word for the same field
 * (`Re` for `Subject`, `Věc` for `Subject`). A field the document has no
 * line for leaves its cell as the template has it. A line a tracked change
 * the output keeps reaches into (its name of the field, its paragraph mark)
 * keeps its place in the body.
 */
const fillHeaderFields = (
  { profile, topLevel, blockById }: Context,
  fill: HeaderFill | null,
): HeaderFill | null => {
  const cells = profile.headerFields;
  if (cells === undefined || cells.length === 0) {
    return fill;
  }
  const lines = readHeadLines(topLevel).filter(({ blockId, lead }) => {
    const block = blockById.get(blockId);
    const leadEnd =
      (block?.text.length ?? 0) -
      (block?.text.trimStart().length ?? 0) +
      lead.length;
    return (
      block?.revisions?.some(
        ({ start, paragraphMark }) =>
          paragraphMark === true || start <= leadEnd,
      ) !== true
    );
  });
  const filled: { field: HeadField; from: string; to: string }[] = [];
  const left: HeadField[] = [];
  const slots: HeaderFill["slots"] = [];
  for (const { field, name, labelBlockId, valueBlockId } of cells) {
    const line = lines.find((candidate) => candidate.field === field);
    if (line === undefined) {
      left.push(field);
      continue;
    }
    slots.push({
      templateBlockId: valueBlockId,
      sourceBlockIds: [line.blockId],
      dropLead: { text: line.lead, shownByTemplateBlockId: labelBlockId },
    });
    filled.push({ field, from: line.word, to: name });
  }
  const letter: HeaderFill = fill ?? {
    slots: [],
    fields: null,
    emptied: [],
    filled: [],
    left: [],
  };
  return {
    ...letter,
    slots: [...letter.slots, ...slots],
    fields: { filled, left },
  };
};

/**
 * A letter's own head goes into the template's letterhead, and a memo's
 * lines for the fields of its header into the cells beside their names;
 * these lines are then no paragraphs of the body.
 */
const takeHeaderLines = (context: Context): void => {
  context.headerFill = fillHeaderFields(context, fillHeader(context));
  if (context.headerFill === null) {
    return;
  }
  const slotted = new Set(
    context.headerFill.slots.flatMap(({ sourceBlockIds }) => sourceBlockIds),
  );
  context.topLevel = context.topLevel.filter(({ id }) => !slotted.has(id));
};

/** The plan option that empties sample lines of the letterhead. */
const emptiedOf = ({
  headerFill,
}: Context): Pick<TemplatePlan, "emptyTemplateBlockIds"> =>
  headerFill === null || headerFill.emptied.length === 0
    ? {}
    : { emptyTemplateBlockIds: headerFill.emptied };

const JUSTIFIED: ReadonlySet<string> = new Set(["both", "distribute"]);

/** One paragraph of the output: the blocks it is made of, its style, and
 *  whether a line break joins them. */
type OutputParagraph = {
  blockIds: string[];
  styleId: string | undefined;
  joinedByBreak: boolean;
};

/** The paragraphs a plan's body writes. A heading and the title joined to
 *  it are one paragraph, in the heading's style. */
const outputParagraphs = (body: TemplatePlan["body"]): OutputParagraph[] => {
  const paragraphs: OutputParagraph[] = [];
  let open: OutputParagraph | null = null;
  for (const item of body) {
    if (item.kind !== "source") {
      open = null;
      continue;
    }
    if (open === null) {
      open = { blockIds: [], styleId: item.styleId, joinedByBreak: false };
      paragraphs.push(open);
    }
    open.blockIds.push(item.blockId);
    for (const { blockId, styleId } of item.nested ?? NO_NESTED) {
      paragraphs.push({ blockIds: [blockId], styleId, joinedByBreak: false });
    }
    if (item.mergeNext === undefined) {
      open = null;
    } else {
      open.joinedByBreak ||= item.mergeNext === "lineBreak";
    }
  }
  return paragraphs;
};

/**
 * Whether the output has to keep the spacing of justified lines that end in
 * a manual line break, with the note that says why. A word processor
 * stretches such a line to the margin unless the document's settings say
 * otherwise, and the output's settings are the template's. The setting is
 * switched on only where that changes how the document looked: its own
 * settings had it, or a paragraph with such a break is justified by the
 * template's style and was not justified before, or got the break by being
 * joined to its heading. A manifest without these facts changes nothing.
 *
 * The setting is the whole document's. Where it is switched on for one
 * paragraph, a paragraph that was justified with such a break in the source,
 * and showed the stretched line there, loses the stretch too: one look for
 * all such lines, and the one nobody sets on purpose goes. The note counts
 * those paragraphs.
 */
const keepsLineBreakSpacing = (
  { blockById, profile, items }: Context,
  compat: DocxBlockManifest["compat"],
  body: TemplatePlan["body"],
): boolean => {
  if (compat === undefined) {
    return false;
  }
  const justifies = (styleId: string | undefined): boolean =>
    JUSTIFIED.has(
      (styleId === undefined
        ? profile.defaultAlignment
        : [
            ...Object.values(profile.roles),
            ...Object.values(profile.annexRoles ?? NO_ANNEX_ROLES),
            profile.partyHead,
          ].find((target) => target?.styleId === styleId)?.alignment) ?? "",
    );
  let blocks = 0;
  let alreadyStretched = 0;
  for (const { blockIds, styleId, joinedByBreak } of outputParagraphs(body)) {
    const broken = blockIds
      .map((id) => blockById.get(id))
      .filter((block) => block?.text.includes("\n") === true);
    if (!justifies(styleId) || (!joinedByBreak && broken.length === 0)) {
      continue;
    }
    const wasStretched =
      !joinedByBreak &&
      broken.every((block) => JUSTIFIED.has(block?.alignment ?? ""));
    if (wasStretched) {
      alreadyStretched += 1;
    } else {
      blocks += 1;
    }
  }
  if (!compat.doNotExpandShiftReturn && blocks === 0) {
    return false;
  }
  items.push({
    kind: "lineBreakSpacingKept",
    reason: compat.doNotExpandShiftReturn ? "source" : "justifiedHere",
    blocks,
    alreadyStretched: compat.doNotExpandShiftReturn ? 0 : alreadyStretched,
  });
  return true;
};

type Marks = {
  references: TemplatePlanReference[];
  highlights: TemplatePlanHighlight[];
};

type MarkOptions = {
  context: Context;
  placed: Placed;
  levelsByList: ReadonlyMap<number, ListLevelFormat[]>;
  references: readonly DetectedReference[];
  highlightColor: string;
};

type Designator = DetectedReference["designators"][number];

type CrossReference = NonNullable<DocxBlock["crossReferences"]>[number];

const NO_CROSS_REFERENCES: readonly CrossReference[] = [];

type Field = Pick<TemplatePlanReference, "instruction" | "expectedText"> & {
  /** Where the field starts when it covers more than the designator. */
  start?: number;
};

/** A citation: the block's text and the designator's span in it. */
type Citation = { text: string; start: number; end: number };

const LABEL_FIELD_REASONS = {
  "case-not-reproducible": "caseNotReproducible",
  "blank-differs": "blankDiffers",
} as const;

/**
 * The field for a citation of a target whose level prints punctuated
 * words: one field over word and number that prints the whole label, or
 * why the citation stays text.
 */
const labelFieldOf = (
  citation: Citation,
  levelText: string,
  label: string | null,
  keepsSourceNumbers: boolean,
): Field | UnlinkedReason => {
  if (label === null) {
    return "punctuatedLevelWords";
  }
  const field = selectLabelField({
    ...citation,
    levelText,
    label,
    keepsSourceNumbers,
  });
  if (field.isOk()) {
    const { instruction, expectedText, start } = field.value;
    return { instruction, expectedText, start };
  }
  const { reason } = field.error;
  if (reason === "case-not-reproducible" || reason === "blank-differs") {
    return LABEL_FIELD_REASONS[reason];
  }
  return reason === "designator-mismatch"
    ? "designatorMismatch"
    : "punctuatedLevelWords";
};

/** `text` without the periods it ends in. */
const withoutTrailingDots = (text: string): string => {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === ".") {
    end -= 1;
  }
  return text.slice(0, end);
};

/**
 * The label a target counted by the source's own list prints (a placed
 * paragraph on a kept list, or a cell paragraph placed with its table whose
 * list is kept); null for any other target.
 */
const keptListLabelOf = (
  { sourceLists, tableOf, blockById }: Context,
  target: Placement | undefined,
  targetBlockId: string,
): string | null => {
  if (target !== undefined) {
    return target.numbered && target.sourceList !== null
      ? (target.block.label?.trim() ?? null)
      : null;
  }
  const block = blockById.get(targetBlockId);
  const numbering = block?.numbering ?? null;
  return tableOf.has(targetBlockId) &&
    numbering !== null &&
    sourceLists.has(numbering.abstractNumId)
    ? (block?.label?.trim() ?? null)
    : null;
};

/**
 * The field for a citation of a target on a kept source list: the list
 * prints what the source prints, so `\n` shows the label without its
 * trailing periods, where that is what the sentence cites.
 */
const keptListFieldOf = (
  { text, start, end }: Citation,
  label: string | null,
): Field | UnlinkedReason => {
  const number = withoutTrailingDots(label ?? "");
  if (number === "") {
    return "targetNotNumbered";
  }
  return text.slice(start, end) === number
    ? { instruction: "\\n \\h", expectedText: number }
    : "designatorMismatch";
};

/** A `REF` switch that shows the target paragraph's number, not its text. */
const SHOWS_NUMBER = /\\[nrw]\b/u;

/** What the general format switch may name for a carried field: that an
 *  update keeps the look of the result before it. */
const KEPT_LOOK = /^(?:mergeformat|charformat)$/iu;

/**
 * The switches a source's `REF` field is carried with: `\h` and a format
 * that keeps the result's look, each at most once. A number switch shows a
 * number the plan may change and a position switch shows words, so a
 * field with either, or with any other format, stays its text.
 */
/** The switches a page reference keeps: `\h`, `\p`, a numeric picture
 *  (a drafter's words in quotes, or digits) and a format that keeps the
 *  result's look. */
const PAGE_SWITCH =
  /\\[hp](?![A-Za-z])|\\#\s*(?:"[^"\\]*"|[^\s"\\]+)|\\\*\s*(?:mergeformat|charformat)\b/giu;
/** Whether a cached field result holds a character it cannot be checked
 *  as text with: a tab, a break, another control character. */
const holdsControlCharacter = (text: string): boolean => {
  for (let at = 0; at < text.length; at += 1) {
    const code = text.codePointAt(at) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
};
const PAGE_FIELD_HEAD = /^\s*PAGEREF\s+(?:"[^"]*"|[^\s"\\]+)/iu;

/** The switches a PAGEREF of the source keeps, or null when it is none or
 *  holds a switch a carried one cannot. */
const pageSwitchesOf = (instruction: string): string | null => {
  const head = PAGE_FIELD_HEAD.exec(instruction);
  if (head === null) {
    return null;
  }
  const rest = instruction.slice(head[0].length);
  if (rest.replace(PAGE_SWITCH, "").trim() !== "") {
    return null;
  }
  return rest.match(PAGE_SWITCH)?.join(" ") ?? "";
};

const carriedSwitchesOf = (instruction: string): string | null => {
  const head = /^\s*REF\s+\S+/iu.exec(instruction);
  if (head === null) {
    return null;
  }
  const parts = instruction.slice(head[0].length).trim().split(/\s+/u);
  const carried: string[] = [];
  for (const [index, part] of parts.entries()) {
    const format = parts[index - 1] === "\\*" ? part : null;
    if (part === "" || format !== null) {
      continue;
    }
    const next = parts[index + 1] ?? "";
    let kept: string | null = null;
    if (part === "\\*" && KEPT_LOOK.test(next)) {
      kept = `\\* ${next.toUpperCase()}`;
    } else if (/^\\h$/iu.test(part)) {
      kept = String.raw`\h`;
    }
    if (kept === null || carried.includes(kept)) {
      return null;
    }
    carried.push(kept);
  }
  return carried.join(" ");
};

const NO_OFFSETS: readonly number[] = [];

/** A number a field counts: digits, or a roman or letter count. */
const COUNTED_NUMBER = /^(?:\d+|\p{L}+)/u;

/**
 * Whether a field's result is `block`'s text as it reads: where the block
 * holds a number a field counts, the result shows a number in its place.
 */
const showsTextOf = (result: string, block: DocxBlock): boolean => {
  let rest = result;
  let from = 0;
  for (const at of block.selfNumbers ?? NO_OFFSETS) {
    const piece = block.text.slice(from, at);
    const number = rest.startsWith(piece)
      ? COUNTED_NUMBER.exec(rest.slice(piece.length))?.[0]
      : undefined;
    if (number === undefined) {
      return false;
    }
    rest = rest.slice(piece.length + number.length);
    from = at;
  }
  return rest === block.text.slice(from);
};

/** Whether a reference's target is an annex that keeps its typed number. */
const typedAnnex = (target: Placement | undefined): boolean =>
  target?.entry?.level === "annex" &&
  target.entry.origin !== "auto" &&
  !target.numbered;

/** The field that stands for a designator citing `target`, or why none
 *  shows exactly what the reference prints. */
const fieldOf = (
  { mode }: Context,
  levelsByList: ReadonlyMap<number, ListLevelFormat[]>,
  citation: Citation,
  target: Placement,
): Field | UnlinkedReason => {
  const { level, sourceLabel, counters } = target;
  const levels =
    level === null ? undefined : levelsByList.get(level.abstractNumId);
  const own = levels?.find(({ ilvl }) => ilvl === level?.ilvl);
  if (levels === undefined || own === undefined || sourceLabel === null) {
    return "targetNotNumbered";
  }
  // Under the house scheme the field shows the template's number, which
  // may differ from the designator the sentence was written with.
  const field = selectReferenceField({
    designatorText: citation.text.slice(citation.start, citation.end),
    levelText: own.lvlText,
    numbering:
      mode === "keepSource"
        ? { mode, sourceLabel }
        : { mode, levels, counters },
  });
  if (field.isOk()) {
    return {
      instruction: field.value.instruction,
      expectedText: field.value.expectedText,
    };
  }
  if (field.error.reason !== "punctuated-words") {
    return "designatorMismatch";
  }
  // No field shows the bare number of such a level; one over the
  // citation's word and number shows the label the output prints.
  return labelFieldOf(
    citation,
    own.lvlText,
    mode === "keepSource" ? sourceLabel : plannedLabelOf(target, levelsByList),
    mode === "keepSource",
  );
};

/** The block a designator cites, or why it names none. */
const targetOf = (
  { decisions }: Context,
  reference: DetectedReference,
  designatorIndex: number,
  { resolution }: Designator,
): { targetBlockId: string } | { reason: UnlinkedReason } | null => {
  switch (resolution.status) {
    case "resolved":
      return { targetBlockId: resolution.targetBlockId };
    case "ambiguous": {
      const decided = decisions.get(
        targetItemId(reference.id, designatorIndex),
      );
      return decided === undefined
        ? { reason: "ambiguous" }
        : { targetBlockId: decided };
    }
    case "unresolved":
      return { reason: "unresolved" };
    case "skipped":
      return null;
    default: {
      resolution satisfies never;
      return panic("Unhandled resolution");
    }
  }
};

type CarryOptions = {
  context: Context;
  placed: Placed;
  /** Takes a span for a mark; false where it cannot carry one. */
  claim: (blockId: string, start: number, end: number) => boolean;
  /** How much of a placed paragraph's text its stripped label takes. */
  strippedLength: (blockId: string) => number;
};

/**
 * The fields of the source that show a placed paragraph's text, kept as
 * fields where the plan writes that paragraph as it reads: the plan's own
 * bookmark on the paragraph holds what the source's did, and the field
 * follows the number a field of the paragraph counts (an annex heading's)
 * as it did. With the spans they take, by block.
 */
const carryCrossReferences = ({
  context: { blocks, exclusions, tableOf },
  placed: { placementById, mergedInto, titleOf },
  claim,
  strippedLength,
}: CarryOptions): {
  references: TemplatePlanReference[];
  spans: Map<string, { start: number; end: number }[]>;
} => {
  const paragraphOf = (blockId: string): string =>
    mergedInto.get(blockId) ?? blockId;
  // A number a field counts reads as in the source only where every
  // paragraph that counts one is placed.
  const countsKept = blocks.every(
    ({ id, selfNumbers }) =>
      selfNumbers === undefined ||
      placementById.has(id) ||
      mergedInto.has(id) ||
      tableOf.has(id),
  );
  const references: TemplatePlanReference[] = [];
  const spans = new Map<string, { start: number; end: number }[]>();
  /**
   * A page reference points at where its target stands, not at its text:
   * it is kept wherever the target is placed, whatever the target reads
   * as, and Word fills its page when the output opens. One whose picture
   * shows the drafter's words (`clause ` in front of the clause's number)
   * keeps showing them, now linked to the output's target.
   */
  const carryPage = (
    block: DocxBlock,
    { start, end, instruction, targetBlockId }: CrossReference,
  ): void => {
    const switches = pageSwitchesOf(instruction);
    const expectedText = block.text.slice(start, end);
    if (
      targetBlockId === null ||
      switches === null ||
      !(
        placementById.has(targetBlockId) ||
        mergedInto.has(targetBlockId) ||
        tableOf.has(targetBlockId)
      ) ||
      exclusions.targets.has(targetBlockId) ||
      paragraphOf(block.id) === paragraphOf(targetBlockId) ||
      expectedText.trim() === "" ||
      // A result that holds a tab or a break is no number the engine can
      // check its field against (a contents line's whole entry).
      holdsControlCharacter(expectedText) ||
      !claim(block.id, start, end)
    ) {
      return;
    }
    const claimed = spans.get(block.id);
    spans.set(
      block.id,
      claimed === undefined ? [{ start, end }] : [...claimed, { start, end }],
    );
    references.push({
      blockId: block.id,
      start,
      end,
      targetBlockId,
      instruction: switches,
      expectedText,
      field: "PAGEREF",
    });
  };
  const carry = (
    block: DocxBlock,
    { start, end, instruction, targetBlockId, targetWhole }: CrossReference,
  ): void => {
    const target =
      targetBlockId === null ? undefined : placementById.get(targetBlockId);
    const switches = carriedSwitchesOf(instruction);
    const expectedText = block.text.slice(start, end);
    if (
      targetBlockId === null ||
      target === undefined ||
      switches === null ||
      !targetWhole ||
      (target.block.selfNumbers !== undefined && !countsKept) ||
      exclusions.targets.has(targetBlockId) ||
      paragraphOf(block.id) === paragraphOf(targetBlockId) ||
      // The paragraph reads as in the source: no label of its own goes or
      // is written as text, and no other paragraph joins it.
      strippedLength(targetBlockId) > 0 ||
      (shownLabelOf(target.block) !== null && !target.numbered) ||
      mergedInto.has(targetBlockId) ||
      titleOf.has(targetBlockId) ||
      !showsTextOf(expectedText, target.block) ||
      !claim(block.id, start, end)
    ) {
      return;
    }
    const taken = spans.get(block.id);
    if (taken === undefined) {
      spans.set(block.id, [{ start, end }]);
    } else {
      taken.push({ start, end });
    }
    references.push({
      blockId: block.id,
      start,
      end,
      targetBlockId,
      instruction: switches,
      expectedText,
    });
  };
  for (const block of blocks) {
    for (const crossReference of block.crossReferences ?? NO_CROSS_REFERENCES) {
      if (PAGE_FIELD_HEAD.test(crossReference.instruction)) {
        carryPage(block, crossReference);
      } else {
        carry(block, crossReference);
      }
    }
  }
  return { references, spans };
};

/** A number as a field shows it: without its trailing periods. */
const fieldNumberOf = (label: string): string =>
  withoutTrailingDots(label.trim());

/**
 * Notes the number fields of the source whose text is not the number of
 * the paragraph they point at, as `\n` (the paragraph's own number) or `\w`
 * (in full context: the numbers of the levels above that its own does not
 * print, in front) would show it. Only plain numbers are judged: a label
 * with words in it (`Článek 3`) or a field's text with blanks is left alone.
 */
const noteStaleReferences = ({ blocks, blockById, items }: Context): void => {
  const context = fullContextsOf(blocks);
  for (const block of blocks) {
    for (const reference of block.crossReferences ?? NO_CROSS_REFERENCES) {
      const stale = staleReferenceOf(block, reference, blockById, context);
      if (stale !== null) {
        items.push(stale);
      }
    }
  }
};

/** The number in full context of each numbered paragraph, by block id. */
const fullContextsOf = (blocks: readonly DocxBlock[]): Map<string, string> => {
  const context = new Map<string, string>();
  const last = new Map<string, DocxBlock>();
  for (const block of blocks) {
    const { numbering } = block;
    const label = (block.label ?? "").trim();
    if (numbering === null || label === "" || numbering.bullet === true) {
      continue;
    }
    const parent =
      numbering.ilvl > 0
        ? last.get(
            `${String(numbering.abstractNumId)}:${String(numbering.ilvl - 1)}`,
          )
        : undefined;
    const printsParent =
      numbering.lvlText?.includes(`%${String(numbering.ilvl)}`) === true;
    const above =
      parent === undefined || printsParent
        ? ""
        : (context.get(parent.id) ?? "");
    context.set(block.id, `${above}${fieldNumberOf(label)}`);
    last.set(
      `${String(numbering.abstractNumId)}:${String(numbering.ilvl)}`,
      block,
    );
  }
  return context;
};

/** The note for one field of the source whose number is stale, or null. */
const staleReferenceOf = (
  block: DocxBlock,
  { start, end, instruction, targetBlockId }: CrossReference,
  blockById: ReadonlyMap<string, DocxBlock>,
  context: ReadonlyMap<string, string>,
): Extract<FormattingNoteItem, { kind: "referenceStale" }> | null => {
  const target =
    targetBlockId === null ? undefined : blockById.get(targetBlockId);
  const label = (target?.label ?? "").trim();
  // Direction marks and the like show nothing.
  const shown = block.text
    .slice(start, end)
    .replaceAll(/\p{Cf}/gu, "")
    .trim();
  if (
    target === undefined ||
    targetBlockId === null ||
    !/\\[nw]\b/u.test(instruction) ||
    label === "" ||
    /\s/u.test(label) ||
    shown === "" ||
    /\s/u.test(shown)
  ) {
    return null;
  }
  const own = fieldNumberOf(label);
  const full = context.get(target.id) ?? own;
  // A field that shows the paragraph's own number behind others may show a
  // context this reading does not know (a list that counts across parts):
  // only another own number is judged.
  const endsWithOwn =
    shown.endsWith(own) &&
    (!/^[\p{L}\p{N}]/u.test(own) ||
      !/[\p{L}\p{N}]/u.test(shown.at(-own.length - 1) ?? ""));
  return shown === own || shown === full || endsWithOwn
    ? null
    : {
        kind: "referenceStale",
        blockId: block.id,
        start,
        end,
        targetBlockId,
        shown,
        current: /\\w\b/u.test(instruction) ? full : own,
      };
};

/** References as fields where a field shows what the source prints, and
 *  highlights where an internal reference has no target. */
const markReferences = ({
  context,
  placed,
  levelsByList,
  references,
  highlightColor,
}: MarkOptions): Marks => {
  const { blocks, blockById, tableOf, index, exclusions, decisions, items } =
    context;
  const { placementById, mergedInto } = placed;
  const marks: Marks = { references: [], highlights: [] };
  const takenSpans = new Map<string, { start: number; end: number }[]>();
  // A cell paragraph is placed with its table, with or without a reading.
  const isPlaced = (blockId: string): boolean =>
    placementById.has(blockId) ||
    mergedInto.has(blockId) ||
    tableOf.has(blockId);
  const strippedLength = (blockId: string): number => {
    const placement = placementById.get(blockId);
    return placement?.numbered === true && placement.entry?.origin === "manual"
      ? placement.entry.manualLength
      : 0;
  };
  const claim = (blockId: string, start: number, end: number): boolean => {
    const taken = takenSpans.get(blockId);
    if (
      !isPlaced(blockId) ||
      exclusions.marks.has(blockId) ||
      start < strippedLength(blockId) ||
      touchesChange(blockById.get(blockId), start, end) ||
      taken?.some((span) => start < span.end && end > span.start) === true
    ) {
      return false;
    }
    if (taken === undefined) {
      takenSpans.set(blockId, [{ start, end }]);
    } else {
      taken.push({ start, end });
    }
    return true;
  };
  // "No such provision" is only as sure as the reading of the document's
  // numbering. Where many automatic labels could not be read, a reference
  // without a target more likely names one of those, and marking it would
  // fill the document with false alarms: it is reported, not highlighted.
  // An annex is headed in words, not by a list, so a missing annex is
  // marked either way.
  const labelled = blocks.filter(
    (block) =>
      block.kind === "paragraph" &&
      printedLabel(block) !== null &&
      !isBulleted(block),
  );
  const unread = labelled.filter(({ id }) => !index.entryByBlockId.has(id));
  const numberingRead =
    unread.length <= labelled.length * UNREAD_LABELS_SHARE_MAX;
  /** Whether the output prints another label for the block than the
   *  source: only the house scheme does that. */
  const isRenumbered = (targetBlockId: string | null): boolean => {
    const target =
      targetBlockId === null ? undefined : placementById.get(targetBlockId);
    const planned =
      target === undefined ? null : plannedLabelOf(target, levelsByList);
    return (
      context.mode === "houseScheme" &&
      planned !== null &&
      planned.trim() !== (target?.sourceLabel ?? "").trim()
    );
  };
  const unlinked = (
    { blockId }: DetectedReference,
    { start, end, level }: Designator,
    reason: UnlinkedReason,
    targetBlockId: string | null = null,
  ) => {
    // A citation left as text names its target by the old number. Where
    // the target got a new one, the place is marked for a person to fix.
    const targetRenumbered = isRenumbered(targetBlockId);
    const unresolved =
      (numberingRead || level === "annex") &&
      (reason === "unresolved" || reason === "ambiguous");
    const highlighted =
      (unresolved || targetRenumbered) && claim(blockId, start, end);
    if (highlighted) {
      marks.highlights.push({ blockId, start, end, color: highlightColor });
    }
    items.push({
      kind: "referenceUnlinked",
      blockId,
      start,
      end,
      reason,
      highlighted,
      ...(targetRenumbered ? { targetRenumbered } : {}),
    });
  };
  const paragraphOf = (blockId: string): string =>
    mergedInto.get(blockId) ?? blockId;
  const carried = carryCrossReferences({
    context,
    placed,
    claim,
    strippedLength,
  });
  pushEach(marks.references, carried.references);
  /** Whether a designator lies in a field the plan carries. */
  const inCarried = (blockId: string, { start, end }: Designator): boolean =>
    carried.spans
      .get(blockId)
      ?.some((span) => start < span.end && end > span.start) === true;
  /** Why the designator cannot be a field to `targetBlockId`, or the field. */
  const link = (
    reference: DetectedReference,
    designator: Designator,
    targetBlockId: string,
  ): UnlinkedReason | TemplatePlanReference => {
    const { start, end } = designator;
    const target = placementById.get(targetBlockId);
    const keptList = keptListLabelOf(context, target, targetBlockId);
    if (
      (keptList === null && (target === undefined || !target.numbered)) ||
      exclusions.targets.has(targetBlockId)
    ) {
      return typedAnnex(target) ? "annexTyped" : "targetNotNumbered";
    }
    const text = blockById.get(reference.blockId)?.text;
    if (text === undefined) {
      return "notPlaceable";
    }
    const field =
      keptList !== null || target === undefined
        ? keptListFieldOf({ text, start, end }, keptList)
        : fieldOf(context, levelsByList, { text, start, end }, target);
    if (typeof field === "string") {
      return field;
    }
    const { instruction, expectedText } = field;
    // A paragraph cites its own number (`this Section 3.2(f)`, `22.11` of
    // `22.11(b)` inside 22.11) through a field that shows the number; one
    // that would show its text would show itself.
    if (
      paragraphOf(reference.blockId) === paragraphOf(targetBlockId) &&
      !SHOWS_NUMBER.test(instruction)
    ) {
      return "sameParagraph";
    }
    const from = field.start ?? start;
    if (touchesChange(blockById.get(reference.blockId), from, end)) {
      return "trackedChange";
    }
    if (renumberedWhenRejected(context, targetBlockId)) {
      return "renumberedWhenRejected";
    }
    return claim(reference.blockId, from, end)
      ? {
          blockId: reference.blockId,
          start: from,
          end,
          targetBlockId,
          instruction,
          expectedText,
        }
      : "notPlaceable";
  };
  for (const reference of references) {
    const scope =
      reference.scope === "unknown"
        ? (decisions.get(scopeItemId(reference.id)) ?? "unknown")
        : reference.scope;
    if (scope === "external") {
      continue;
    }
    for (const [position, designator] of reference.designators.entries()) {
      if (inCarried(reference.blockId, designator)) {
        continue;
      }
      if (scope === "unknown") {
        unlinked(reference, designator, "undecidedScope");
        continue;
      }
      const target = targetOf(context, reference, position, designator);
      if (target === null) {
        continue;
      }
      const linked =
        "reason" in target
          ? target.reason
          : link(reference, designator, target.targetBlockId);
      if (typeof linked === "string") {
        unlinked(
          reference,
          designator,
          linked,
          "reason" in target ? null : target.targetBlockId,
        );
      } else {
        marks.references.push(linked);
      }
    }
  }
  return marks;
};

/** Labels that stay text or are lost, suspected references and roles the
 *  template has no style for. */
const noteReadings = (
  { items, stylelessRoles }: Context,
  { placements }: Placed,
  references: readonly DetectedReference[],
  suspicions: readonly ReferenceSuspicion[],
): void => {
  for (const { entry, numbered, keptReason, block } of placements) {
    // An annex heading is typed by the template's own convention.
    const byConvention =
      keptReason === "noListLevel" && entry?.level === "annex";
    // An automatic label that no list prints is reported with the plan
    // item that writes it as text.
    if (
      numbered ||
      keptReason === null ||
      byConvention ||
      entry?.origin !== "manual"
    ) {
      continue;
    }
    items.push({
      kind: "labelKeptAsText",
      blockId: block.id,
      reason: keptReason,
    });
  }
  const referenceById = new Map(
    references.map((reference) => [reference.id, reference]),
  );
  for (const suspicion of suspicions) {
    const reference = referenceById.get(suspicion.referenceId);
    const designator = reference?.designators[suspicion.designatorIndex];
    if (reference === undefined || designator === undefined) {
      continue;
    }
    items.push({
      kind: "referenceSuspected",
      blockId: reference.blockId,
      start: designator.start,
      end: designator.end,
      citedBlockId: suspicion.citedBlockId,
      suggestedBlockId: suspicion.suggestedBlockId,
      confidence: suspicion.confidence,
    });
  }
  for (const [role, count] of stylelessRoles) {
    items.push({ kind: "roleWithoutStyle", role, blocks: count });
  }
  const asText = placements.filter(
    ({ role, block, entry }) =>
      role === "articleHeading" && runsOn(block, entry),
  ).length;
  if (asText > 0) {
    items.push({ kind: "articlesSetAsText", blocks: asText });
  }
};

/** What a plan asks for one source paragraph's label. */
type LabelRequest = {
  numbered: boolean;
  stripLabel: string | null;
  labelAsText: boolean;
};

const NO_LABEL_REQUEST: LabelRequest = {
  numbered: false,
  stripLabel: null,
  labelAsText: false,
};

const labelRequestOf = ({
  numbering,
  stripLabel,
  labelAsText,
}: TemplatePlanNestedParagraph): LabelRequest => ({
  numbered: typeof numbering === "object" && numbering !== null,
  stripLabel: stripLabel ?? null,
  labelAsText: labelAsText === true,
});

/** Every source paragraph the body places, with what the plan asks for its
 *  label. Read off the finished body, not off the steps that built it. */
const labelRequests = (
  { blockById }: Context,
  body: TemplatePlan["body"],
): Map<string, LabelRequest> => {
  const requests = new Map<string, LabelRequest>();
  for (const item of body) {
    if (item.kind === "slot") {
      for (const id of item.sourceBlockIds) {
        requests.set(id, NO_LABEL_REQUEST);
      }
    }
    if (item.kind !== "source") {
      continue;
    }
    requests.set(item.blockId, labelRequestOf(item));
    const table = blockById.get(item.blockId);
    if (table?.kind !== "table") {
      continue;
    }
    for (const { id } of insideOf(table, blockById)) {
      requests.set(id, NO_LABEL_REQUEST);
    }
    for (const nested of item.nested ?? NO_NESTED) {
      requests.set(nested.blockId, labelRequestOf(nested));
    }
  }
  return requests;
};

type LabelCheckOptions = {
  context: Context;
  placed: Placed;
  levelsByList: ReadonlyMap<number, readonly ListLevelFormat[]>;
  body: TemplatePlan["body"];
};

/**
 * The placed paragraphs that would not show the label the source shows.
 *
 * A label the source shows is automatic or typed and stripped. The output
 * shows it when the paragraph's list prints the same label, or when it is
 * written as text. The house scheme renumbers on purpose, so there a list
 * may print another label, but never none.
 */
const checkLabels = ({
  context,
  placed,
  levelsByList,
  body,
}: LabelCheckOptions): PlannedLabelIssue[] => {
  const issues: PlannedLabelIssue[] = [];
  for (const [blockId, request] of labelRequests(context, body)) {
    const block = context.blockById.get(blockId);
    if (block?.kind !== "paragraph") {
      continue;
    }
    const shown = shownLabelOf(block);
    const source = shown ?? request.stripLabel?.trim() ?? null;
    if (source === null) {
      continue;
    }
    const placement = placed.placementById.get(blockId);
    // A cell paragraph without a placement is numbered only by the
    // source's own list, which prints what the source shows.
    let planned: string | null = null;
    if (request.numbered) {
      planned =
        placement === undefined
          ? shown
          : plannedLabelOf(placement, levelsByList);
    }
    if (!request.numbered) {
      if (shown === null || !request.labelAsText) {
        issues.push({ blockId, kind: "lost" });
      }
    } else if (
      request.labelAsText ||
      (context.mode === "keepSource" &&
        planned?.trim() !== closeNumberParts(source))
    ) {
      issues.push({ blockId, kind: "differs" });
    }
  }
  return issues;
};

/** The paragraphs whose automatic label the plan writes as text. */
const noteConvertedLabels = (
  { items }: Context,
  { placementById }: Placed,
  requests: ReadonlyMap<string, LabelRequest>,
): number => {
  let converted = 0;
  for (const [blockId, { labelAsText }] of requests) {
    if (!labelAsText) {
      continue;
    }
    converted += 1;
    const placement = placementById.get(blockId);
    items.push({
      kind: "labelConvertedToText",
      blockId,
      reason:
        placement?.keptReason ??
        (placement?.entry === null ? "unreadable" : "noListLevel"),
    });
  }
  return converted;
};

/**
 * Builds the plan for one document and one template profile, and the note
 * that says what was linked, what was left as text and why. Pure: the same
 * readings give the same plan.
 */
/**
 * Where the template is in another language than the document: the label
 * words of the template's own scheme go into the document's language, and
 * the note says what language each is in.
 */
const noteLanguages = (
  { items, mode }: Context,
  languages: PlanLanguages | undefined,
  numbering: Pick<
    Parameters<typeof levelsInLanguage>[0],
    "patches" | "levelsByList"
  >,
): void => {
  if (
    languages === undefined ||
    languages.template.includes(languages.document)
  ) {
    return;
  }
  items.push({
    kind: "templateLanguageDiffers",
    document: languages.document,
    template: [...languages.template],
    labelLevels:
      mode === "houseScheme"
        ? levelsInLanguage({ languages, ...numbering })
        : 0,
  });
};

/** Says how many paragraphs were kept with the next and how many hang. */
const noteParagraphOptions = (
  { items }: Context,
  { keptWithNext, closingLines, tabStops, itemIndents }: Placed,
  body: TemplatePlan["body"],
): void => {
  if (itemIndents.size > 0) {
    items.push({ kind: "continuationsIndented", blocks: itemIndents.size });
  }
  if (keptWithNext.size > 0) {
    items.push({ kind: "linesKeptWithNext", blocks: keptWithNext.size });
  }
  if (closingLines.size > 0) {
    items.push({ kind: "closingKeptTogether", blocks: closingLines.size });
  }
  // A line under an item that hangs its own mark is counted with the
  // continuations, not with the numbers written as text.
  const hung = body.filter(
    (item) =>
      item.kind === "source" &&
      item.indent?.hanging !== undefined &&
      !itemIndents.has(item.blockId),
  ).length;
  if (hung > 0) {
    items.push({ kind: "textLabelsHung", blocks: hung });
  }
  if (tabStops.size > 0) {
    items.push({ kind: "partyLinesAligned", blocks: tabStops.size });
  }
  let aligned = 0;
  for (const item of body) {
    if (item.kind === "source") {
      aligned +=
        (item.alignment === undefined ? 0 : 1) +
        (item.nested ?? NO_NESTED).filter(
          (nested) => nested.alignment !== undefined,
        ).length;
    }
  }
  if (aligned > 0) {
    items.push({ kind: "alignmentsKept", blocks: aligned });
  }
  let tight = 0;
  for (const item of body) {
    if (item.kind === "source") {
      tight += (item.nested ?? NO_NESTED).filter(
        (nested) => nested.spacing !== undefined,
      ).length;
    }
  }
  if (tight > 0) {
    items.push({ kind: "cellSpacingKept", blocks: tight });
  }
  const closed = body.filter(
    (item) =>
      item.kind === "source" &&
      item.stripLabel !== undefined &&
      item.stripLabel !== closeNumberParts(item.stripLabel),
  ).length;
  if (closed > 0) {
    items.push({ kind: "numberPartsClosed", blocks: closed });
  }
  const joined = body.filter(
    (item) => item.kind === "source" && item.stripLabelBreak === true,
  ).length;
  if (joined > 0) {
    items.push({ kind: "headingBreaksDropped", blocks: joined });
  }
};

/**
 * Builds the plan; where a label stays text whose level's text names
 * levels that end up elsewhere than they were placed (a clause deeper than
 * the template's levels under a parent moved to a spare level), builds it
 * once more with the levels the first build settled on, and keeps that
 * build where it writes fewer labels as text.
 */
export const buildTemplatePlan = (options: BuildOptions): BuiltPlan => {
  const first = buildOnce(options, null);
  if (options.mode !== "keepSource") {
    return first.built;
  }
  const unsettled = new Set(
    first.placements
      .filter(
        ({ numbered, keptReason, block }) =>
          !numbered &&
          keptReason !== null &&
          SETTLED_RETRY_REASONS.has(keptReason) &&
          block.numbering?.lvlText !== undefined,
      )
      .map(({ block }) => block.id),
  );
  if (unsettled.size === 0) {
    return first.built;
  }
  // One more build in which the labels the first left as text read their
  // level's text through the levels their parents ended up on (a spare
  // level a parent was moved to); every other paragraph reads as before.
  const second = buildOnce(options, {
    levels: settledLevelsOf(first.placements),
    blockIds: unsettled,
  });
  return second.built.labelsNotKept.length === 0 &&
    second.built.note.counts.labelsConvertedToText <=
      first.built.note.counts.labelsConvertedToText
    ? second.built
    : first.built;
};

/** Labels kept as text that the levels a build settled on may answer. */
const SETTLED_RETRY_REASONS: ReadonlySet<LabelKeptReason> = new Set([
  "unreadable",
  "formatConflict",
]);

/** By source list definition and level: the level its numbered paragraphs
 *  ended up on, the last one's. */
const settledLevelsOf = (
  placements: readonly Placement[],
): Map<number, Map<number, ProfileListLevel>> => {
  const settled = new Map<number, Map<number, ProfileListLevel>>();
  for (const { block, numbered, level } of placements) {
    const { numbering } = block;
    if (numbering === null || !numbered || level === null) {
      continue;
    }
    const levels =
      settled.get(numbering.abstractNumId) ??
      new Map<number, ProfileListLevel>();
    levels.set(numbering.ilvl, level);
    settled.set(numbering.abstractNumId, levels);
  }
  return settled;
};

const buildOnce = (
  {
    manifest,
    profile,
    references,
    roles,
    mode,
    index = buildLabelIndex(manifest),
    decisions = new Map<string, string>(),
    roleItems,
    suspicions = [],
    exclusions = NO_EXCLUSIONS,
    sourceHighlightColors,
    trackedChangesStated = false,
    rejectedView,
    languages,
  }: BuildOptions,
  levelHints: Context["levelHints"],
): { built: BuiltPlan; placements: readonly Placement[] } => {
  const { blocks } = manifest;
  const tableOf = new Map<string, string>();
  for (const block of blocks) {
    if (block.cells !== undefined) {
      for (const id of block.cells.flatMap(({ blockIds }) => blockIds)) {
        tableOf.set(id, block.id);
      }
    }
  }
  const context: Context = {
    pageMarks: NO_PAGE_MARKS,
    blocks,
    blockById: new Map(blocks.map((block) => [block.id, block])),
    tableOf,
    topLevel: blocks.filter(({ id }) => !tableOf.has(id)),
    sections: manifest.sections ?? NO_SECTIONS,
    keptSections: NO_KEPT_SECTIONS,
    index,
    profile,
    mode,
    exclusions,
    decisions,
    proposalById: new Map(roles.map((role) => [role.blockId, role])),
    outline: outlineOf(profile),
    annex: annexOf(profile),
    stylelessRoles: new Map(),
    items: [],
    headerFill: null,
    rejectedNumbers: rejectedNumbersOf(manifest, rejectedView),
    sourceLists: new Set(),
    sourceLevels: new Map(),
    levelHints,
  };
  takeHeaderLines(context);

  context.keptSections = wideTableSections(context, sectionsToKeep(context));
  context.pageMarks = pageMarksToDrop(context);
  const placed = placeParagraphs(context);
  const { patches, levelsByList, sourceLists } = numberPlacements({
    placements: placed.placements,
    mode,
    spareLevels: profile.spareLevels,
    markLevels: profile.markLevels,
    loose: looseCellsOf(context, placed),
    excluded: exclusions.numbering,
  });
  context.sourceLists = sourceLists;
  if (sourceLists.size > 0) {
    indentContinuations(context, placed, { settled: true });
  }
  noteLanguages(context, languages, { patches, levelsByList });
  const breaks = breaksHeadings(profile, placed);
  settleBrokenHeadings(context, placed, patches, breaks);
  const { body, placedCount, contentsKept } = buildBody(
    context,
    placed,
    breaks,
  );
  // With every colour taken the first still marks the place.
  const highlightColor =
    UNRESOLVED_REFERENCE_HIGHLIGHTS.find(
      (color) => !sourceHighlightColors.includes(color),
    ) ?? UNRESOLVED_REFERENCE_HIGHLIGHTS[0];
  const marks = markReferences({
    context,
    placed,
    levelsByList,
    references,
    highlightColor,
  });
  const labelsConvertedToText = noteConvertedLabels(
    context,
    placed,
    labelRequests(context, body),
  );
  noteReadings(context, placed, references, suspicions);
  noteUncertainRoles(context, placed.placements, roleItems);
  noteStaleReferences(context);
  noteTrackedChanges(context, placed, manifest, trackedChangesStated);

  const health = profile.health ?? NO_HEALTH;
  const drawn = {
    levels: health.filter(({ kind }) => kind === "numberDrawnAsPicture").length,
    styles: health.filter(({ kind }) => kind === "textDrawnAsPicture").length,
  };
  if (drawn.levels > 0 || drawn.styles > 0) {
    context.items.push({ kind: "invisibleEffectsRemoved", ...drawn });
  }
  for (const finding of health) {
    const evened =
      finding.kind === "levelSetApart" && profile.levelLooks !== "asTemplate"
        ? placed.placements.filter(
            ({ role, styleId }) =>
              role === finding.role && styleId === finding.insteadStyleId,
          ).length
        : 0;
    if (finding.kind === "levelSetApart" && evened > 0) {
      context.items.push({
        kind: "levelStyleEvened",
        role: finding.role,
        styleId: finding.styleId,
        insteadStyleId: finding.insteadStyleId,
        blocks: evened,
      });
    }
  }
  noteParagraphOptions(context, placed, body);
  const lineBreakSpacing = keepsLineBreakSpacing(
    context,
    manifest.compat,
    body,
  );

  const plan: TemplatePlan = {
    version: 1,
    sourceSha256: manifest.sha256,
    templateSha256: profile.templateSha256,
    ...trackedChoiceOf(manifest),
    body,
    omit: [...placed.omitted].map(([blockId, reason]) => ({ blockId, reason })),
    ...emptiedOf(context),
    ...(patches.length === 0 ? {} : { numberingPatches: patches }),
    ...(marks.references.length === 0 ? {} : { references: marks.references }),
    ...(marks.highlights.length === 0 ? {} : { highlights: marks.highlights }),
    fields: {
      freezeKinds: profile.fields.freezeKinds,
      // Word fills a field's result when it opens the file; without that a
      // kept table of contents would show the template's sample entries.
      updateOnOpen: marks.references.length > 0 || contentsKept,
      // Headings the source's contents list deeper than the template's
      // field collects are listed by the outline level they were given.
      ...(contentsKept && placed.outlineLevels.size > 0
        ? { contentsOutlineLevels: true }
        : {}),
    },
    ...(lineBreakSpacing ? { compat: { doNotExpandShiftReturn: true } } : {}),
    ...(context.keptSections.last === undefined
      ? {}
      : { lastSection: context.keptSections.last }),
    // A template whose last section is not its body's (an annex, a
    // signature page) gives the output the body's page and headers.
    ...(context.profile.bodySection === undefined
      ? {}
      : { bodySection: context.profile.bodySection }),
    // The template's headers and footers stay; the source's (a notice, a
    // draft line, a logo, a page number) are added to them.
    sourceHeaders: "keep",
    // Comments stay on the text they were made on.
    comments: "keep",
    // A link to a heading of the document (a contents line) still jumps.
    internalLinks: "keep",
    // A red note or a grey placeholder keeps its colour.
    textColors: "keep",
  };
  const built: BuiltPlan = {
    plan,
    note: {
      mode,
      counts: {
        placed: placedCount,
        omitted: placed.omitted.size,
        numbered: placed.placements.filter(({ numbered }) => numbered).length,
        labelsConvertedToText,
        pageStarts: placed.pageStarts.size,
        sectionsKept:
          context.keptSections.ends.size +
          (context.keptSections.last === undefined ? 0 : 1),
        numberingPatches: patches.length,
        referencesLinked: marks.references.length,
        referencesUnlinked: context.items.filter(
          ({ kind }) => kind === "referenceUnlinked",
        ).length,
        referencesHighlighted: marks.highlights.length,
      },
      items: context.items,
    },
    labelsNotKept: checkLabels({ context, placed, levelsByList, body }),
  };
  return { built, placements: placed.placements };
};
