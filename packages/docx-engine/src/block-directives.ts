/**
 * DOCX block-directive pre-processor.
 *
 * Scans OOXML body paragraphs for block tags
 * ({% if %}, {% for %}, etc.), evaluates conditions, expands
 * loops, and strips directive paragraphs — all before
 * value substitution.
 *
 * Templates without block directives skip all processing
 * (fast-path check via regex on raw XML).
 *
 * Placement decides what a block directive acts on. Both families
 * ({% if %} and {% for %}) read a table row as one unit:
 *   - ROW REPEAT: when the opener `{% for %}` and its matching
 *     `{% endfor %}` are paragraphs confined to the SAME table row
 *     (`w:tr`), the whole row is cloned once per item and the two
 *     marker paragraphs are stripped from the output rows. Zero
 *     items removes the row.
 *   - ROW CONDITION: when an `{% if %}` block's directive paragraphs
 *     (including its `{% elif %}`/`{% else %}` branches) are
 *     confined to one `w:tr`, the row is the unit: no winning
 *     branch removes the whole row, and a winning branch keeps the
 *     row with the directive and losing-branch paragraphs removed.
 *     A block spanning several cells of the row (opener in the
 *     first cell, closer in the last) therefore conditions the
 *     row's whole content, which is what a bilingual
 *     "Polish | English" row needs.
 *   - BLOCK REPEAT / BLOCK CONDITION: when the opener and closer
 *     are block-level siblings (typically direct children of
 *     `w:body`), every block child between them — paragraphs AND
 *     whole tables (`w:tbl`) — is cloned or pruned as a unit.
 * A marker pair that straddles a table boundary (opener in a row,
 * closer outside it, or the two in different rows) is ambiguous:
 * it is reported as a {@link TemplateStructureError} and its
 * markers are neutralized rather than producing corrupt XML.
 *
 * Every removal goes through {@link removeBlockUnit}, which repairs
 * the containers a removal can invalidate: a `w:tc` must keep at
 * least one `w:p` and a `w:tbl` at least one `w:tr`, or Word
 * reports the file as corrupt.
 *
 * Nested loops resolve through per-item recursion: an inner
 * `{% for f in outer.sub %}` keeps its path and is expanded against
 * the outer item's context (so `outer.sub` resolves to that item's
 * array), while the outer pass defers rewriting placeholders that
 * belong to the inner loop (`{{ f.field }}`). This is what lets a
 * body-level `{% for c in contracts %}` wrap a table whose single
 * template row repeats over `{% for f in c.fields %}`.
 *
 * Word list numbering (`w:numPr`) survives loop expansion
 * untouched: every cloned paragraph keeps its original
 * `w:numId`, so Word numbers all iterations as one continuous
 * sequence (counters live on the abstract definition, not the
 * paragraph) — the legal-document expectation. Restarting per
 * iteration would require cloning `w:num`/`w:abstractNum`
 * entries and would still leak shared counters through
 * `w:numStyleLink`, so it is deliberately not offered. The only
 * numbering.xml knowledge needed here is reference validity:
 * see {@link collectValidNumIds} / {@link pruneDanglingNumPr}.
 */

import { panic } from "better-result";
import * as slimdom from "slimdom";

import { pushEach } from "@stll/collections";
import {
  blockDirectiveLinePattern,
  classifyMarker,
  evaluateCondition,
  hasBlockDirectivePattern,
  isBlockDirectiveKind,
  loopPattern,
  MARKER_OUTPUT_BODY,
  MARKER_STATEMENT_BODY,
  markerPattern,
  numPattern,
  refPattern,
  resolvePath,
} from "@stll/template-conditions";
import type { LoopProperty, NamedCondition } from "@stll/template-conditions";
import { escapeRegExp } from "@stll/text-normalize";

import {
  ancestorByLocalName,
  isElement,
  paragraphText,
  removeBlockUnit,
  W_NS,
} from "./ooxml";
import { paragraphSpanText, replaceParagraphTextRanges } from "./rich-patch";
import {
  authoredParagraphIndices,
  normalizeRowBlockMarkers,
} from "./row-block-markers";
import type {
  BlockDirective,
  DirectiveBlock,
  IfBlock,
  IfBranch,
  LoopBlock,
  RichPatchValue,
  TemplateData,
  TemplateStructureError,
} from "./types";

export { evaluateCondition, resolvePath };

/**
 * Symbol key under which the fill pipeline stashes the *raw* (pre-format)
 * values of fields that a later step rewrites to a display string, so that
 * `{% if %}` conditions evaluate against the original value. Today this carries
 * date fields: a `date` input is submitted as an ISO `YYYY-MM-DD` string, then
 * `applyDateFields` rewrites it in place to localized display text (e.g.
 * "13. června 2028") for substitution. The condition engine's ordering
 * comparisons (`>`, `<`, …) only work on the ISO shape, so a field that is both
 * formatted *and* referenced by a condition must be compared raw. The overlay
 * is keyed by field path and read by {@link processBlockDirectives} when
 * building the condition-evaluation context.
 *
 * A Symbol key (not a string) is deliberate: the same shared values map is
 * iterated as field paths everywhere else (substitution, `flattenTemplateData`,
 * unmatched/unused diagnostics, `isTemplateData`), all of which use
 * `Object.keys`/`values`/`entries` and so skip symbol keys. The overlay
 * therefore travels on the map without ever colliding with a user field path or
 * leaking into substitution. It survives object spread (`{ ...values }`), so it
 * reaches `fillTemplate` across the boundaries that copy the map.
 */
export const CONDITION_RAW_VALUES = Symbol("condition-raw-values");

/** Read the raw-value condition overlay stashed under {@link CONDITION_RAW_VALUES}. */
export const readConditionRawValues = (
  values: object,
): Record<string, string> | undefined => {
  const overlay: unknown = Reflect.get(values, CONDITION_RAW_VALUES);
  return isStringRecord(overlay) ? overlay : undefined;
};

/** Narrow `unknown` to a `Record<string, string>` (the overlay shape). */
const isStringRecord = (v: unknown): v is Record<string, string> =>
  typeof v === "object" &&
  v !== null &&
  Object.values(v).every((entry) => typeof entry === "string");

/**
 * Overlay one loop row's raw (pre-format) values onto its iteration context, so
 * an inner-loop `{% if dob > "2028-01-01" %}` compares the original ISO date
 * rather than the localized display text the date step wrote into the row for
 * substitution. Raw values are stashed by field path under
 * `<valuePath>.<index>.<subPath>` (see {@link CONDITION_RAW_VALUES}); each match
 * publishes both the bare item-relative path and every qualified loop alias.
 * Condition evaluation therefore sees the raw value regardless of whether the
 * author used shorthand, the declared nested path, or a rewritten loop path.
 */
type ApplyRowRawOverlayOptions = {
  aliasPaths: readonly string[];
  index: number;
  itemContext: Record<string, unknown>;
  rawValues: Record<string, string> | undefined;
  valuePath: string;
};

const applyRowRawOverlay = ({
  aliasPaths,
  index,
  itemContext,
  rawValues,
  valuePath,
}: ApplyRowRawOverlayOptions): void => {
  if (!rawValues) {
    return;
  }
  const prefix = `${valuePath}.${index}.`;
  const uniqueAliasPaths = new Set(aliasPaths);
  for (const [key, raw] of Object.entries(rawValues)) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const relativePath = key.slice(prefix.length);
    Object.defineProperties(
      itemContext,
      Object.getOwnPropertyDescriptors(
        Object.fromEntries([
          [relativePath, raw],
          ...[...uniqueAliasPaths].map((aliasPath) => [
            `${aliasPath}.${relativePath}`,
            raw,
          ]),
        ]),
      ),
    );
  }
};

// ── Regex patterns ───────────────────────────────────────

// Canonical patterns from @stll/template-conditions (markers.ts).
/** Matches a block directive as the sole paragraph content. */
const DIRECTIVE_RE = blockDirectiveLinePattern();

/** Fast-path: does the raw XML contain any block directives? */
export const HAS_BLOCK_DIRECTIVES_RE = hasBlockDirectivePattern();

// ── Type guards ─────────────────────────────────────────

/** Narrow `unknown` to a string-keyed record. */
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

/** Check if a value is a RichPatchValue (string or rich text). */
const isRichPatchValue = (v: unknown): v is RichPatchValue =>
  typeof v === "string" ||
  (typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    "paragraphs" in v);

const isUnknownArray = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value);

// ── Directive scanning ───────────────────────────────────

/** A body's paragraphs, in document order, as a stable snapshot. */
const bodyParagraphs = (body: slimdom.Element): slimdom.Element[] => [
  ...body.getElementsByTagNameNS(W_NS, "p"),
];

/** How deep blocks nest at most: each pass of a rendering resolves one level. */
export const MAX_BLOCK_NESTING = 20;

/**
 * Extract block directives from body paragraphs.
 * Returns directives in document order.
 */
export const scanBlockDirectives = (body: slimdom.Element): BlockDirective[] =>
  scanDirectivesInParagraphs(bodyParagraphs(body));

/**
 * Extract block directives from an ordered paragraph list. Every
 * `paragraphIndex` addresses THAT list, so a caller resolving indices must hold
 * the same array for the whole pass: a block that deletes a table row shifts
 * document positions, while the snapshot's element references stay valid.
 */
const scanDirectivesInParagraphs = (
  paragraphs: readonly slimdom.Element[],
): BlockDirective[] => {
  const directives: BlockDirective[] = [];

  for (const [i, p] of paragraphs.entries()) {
    const text = paragraphText(p);
    const match = DIRECTIVE_RE.exec(text);
    if (!match) {
      continue;
    }

    const tag = match.groups?.["tag"];
    const rawExpr = match.groups?.["expr"];
    if (!tag || rawExpr === undefined) {
      continue;
    }
    // One parser for the tag body: the line pattern only proves the paragraph
    // is a tag, the grammar package decides what it says.
    const meta = classifyMarker(`${tag} ${rawExpr}`, "statement");
    if (!meta || !isBlockDirectiveKind(meta.kind)) {
      continue;
    }
    if (meta.kind === "for") {
      directives.push({
        kind: meta.kind,
        expression: meta.path,
        alias: meta.alias,
        filters: meta.filters,
        paragraphIndex: i,
      });
      continue;
    }
    if (meta.kind === "if" || meta.kind === "elif") {
      // The expression is the bare one the evaluator reads: a chain on the tag
      // configures the boolean it names and is never part of the condition.
      directives.push({
        kind: meta.kind,
        expression: meta.expr,
        filters: meta.filters,
        paragraphIndex: i,
      });
      continue;
    }
    directives.push({ kind: meta.kind, expression: "", paragraphIndex: i });
  }

  return directives;
};

// ── Block tree parsing ───────────────────────────────────

type ParseResult = {
  blocks: DirectiveBlock[];
  errors: TemplateStructureError[];
};

/**
 * Parse a flat list of directives into a nested block tree.
 * Validates matching open/close pairs and reports errors.
 */
export const parseBlockTree = (
  directives: readonly BlockDirective[],
): ParseResult => {
  const blocks: DirectiveBlock[] = [];
  const errors: TemplateStructureError[] = [];

  let i = 0;

  const parseBlocks = (): DirectiveBlock[] => {
    const result: DirectiveBlock[] = [];

    while (i < directives.length) {
      const d = directives[i];
      if (!d) {
        break;
      }

      if (d.kind === "if") {
        const ifBlock = parseIfBlock();
        if (ifBlock) {
          result.push(ifBlock);
        }
      } else if (d.kind === "for") {
        const eachBlock = parseLoopBlock();
        if (eachBlock) {
          result.push(eachBlock);
        }
      } else {
        // These are handled by their parent parsers
        break;
      }
    }

    return result;
  };

  const parseIfBlock = (): IfBlock | null => {
    const opening = directives[i];
    if (!opening) {
      return null;
    }
    const directiveParagraphs = [opening.paragraphIndex];
    const branches: IfBranch[] = [];

    i++; // skip #if

    // First branch starts after #if
    let branchCondition = opening.expression;
    let branchStart = opening.paragraphIndex + 1;

    while (i < directives.length) {
      const d = directives[i];
      if (!d) {
        break;
      }

      if (d.kind === "if" || d.kind === "for") {
        // Nested block — skip over it by recursively parsing
        const nested = d.kind === "if" ? parseIfBlock() : parseLoopBlock();
        if (!nested) {
          break;
        }
        continue;
      }

      if (d.kind === "elif") {
        branches.push({
          condition: branchCondition,
          contentStart: branchStart,
          contentEnd: d.paragraphIndex,
        });
        directiveParagraphs.push(d.paragraphIndex);
        branchCondition = d.expression;
        branchStart = d.paragraphIndex + 1;
        i++;
        continue;
      }

      if (d.kind === "else") {
        branches.push({
          condition: branchCondition,
          contentStart: branchStart,
          contentEnd: d.paragraphIndex,
        });
        directiveParagraphs.push(d.paragraphIndex);
        branchCondition = ""; // empty = always true (else)
        branchStart = d.paragraphIndex + 1;
        i++;
        continue;
      }

      if (d.kind === "endif") {
        branches.push({
          condition: branchCondition,
          contentStart: branchStart,
          contentEnd: d.paragraphIndex,
        });
        directiveParagraphs.push(d.paragraphIndex);
        i++;
        return { kind: "if", branches, directiveParagraphs };
      }

      errors.push({
        message: "Unexpected {% endfor %} inside {% if %} block",
        paragraphIndex: d.paragraphIndex,
        directive: "{% endfor %}",
      });
      i++;
      break;
    }

    // Unclosed {% if %}
    errors.push({
      message: "Unclosed {% if %} block",
      paragraphIndex: opening.paragraphIndex,
      directive: `{% if ${opening.expression} %}`,
    });
    return null;
  };

  const parseLoopBlock = (): LoopBlock | null => {
    const opening = directives[i];
    if (!opening) {
      return null;
    }
    const directiveParagraphs = [opening.paragraphIndex];

    i++; // skip {% for %}

    const contentStart = opening.paragraphIndex + 1;

    while (i < directives.length) {
      const d = directives[i];
      if (!d) {
        break;
      }

      if (d.kind === "if" || d.kind === "for") {
        // Nested block — skip over it
        const nested = d.kind === "if" ? parseIfBlock() : parseLoopBlock();
        if (!nested) {
          break;
        }
        continue;
      }

      if (d.kind === "endfor") {
        directiveParagraphs.push(d.paragraphIndex);
        i++;
        return {
          kind: "for",
          alias: opening.alias ?? opening.expression,
          arrayPath: opening.expression,
          contentStart,
          contentEnd: d.paragraphIndex,
          directiveParagraphs,
        };
      }

      if (d.kind === "endif") {
        errors.push({
          message: "Unexpected {% endif %} inside {% for %} block",
          paragraphIndex: d.paragraphIndex,
          directive: "{% endif %}",
        });
        i++;
        break;
      }

      errors.push({
        message: `Unexpected {% ${d.kind} %} inside {% for %} block`,
        paragraphIndex: d.paragraphIndex,
        directive: `{% ${d.kind} %}`,
      });
      i++;
      continue;
    }

    // Unclosed {% for %}
    errors.push({
      message: "Unclosed {% for %} block",
      paragraphIndex: opening.paragraphIndex,
      directive: `{% for ${opening.alias ?? "item"} in ${opening.expression} %}`,
    });
    return null;
  };

  pushEach(blocks, parseBlocks());

  // Check for orphaned closing directives
  while (i < directives.length) {
    const d = directives[i];
    if (!d) {
      i++;
      continue;
    }
    if (
      d.kind === "endif" ||
      d.kind === "endfor" ||
      d.kind === "elif" ||
      d.kind === "else"
    ) {
      const tag = `{% ${d.kind} %}`;
      errors.push({
        message: `Orphaned ${tag} without matching opening directive`,
        paragraphIndex: d.paragraphIndex,
        directive: tag,
      });
    }
    i++;
  }

  return { blocks, errors };
};

// ── Data flattening ──────────────────────────────────────

/**
 * Recursively flatten nested objects into dot-separated keys.
 * `{ company: { name: "Foo" } }` → `{ "company.name": "Foo" }`
 *
 * Arrays and RichPatchValues are not flattened further.
 */
export const flattenTemplateData = (
  data: TemplateData,
  prefix = "",
): Record<string, RichPatchValue> => {
  const result = new Map<string, RichPatchValue>();

  for (const [key, value] of Object.entries(data)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;

    if (isRichPatchValue(value)) {
      result.set(fullKey, value);
    } else if (typeof value === "number") {
      result.set(fullKey, String(value));
    } else if (typeof value === "boolean") {
      result.set(fullKey, String(value));
    } else if (Array.isArray(value)) {
      // Arrays are not flattened — handled by {% for %}
    } else if (typeof value === "object") {
      for (const [nestedKey, nestedValue] of Object.entries(
        flattenTemplateData(value, fullKey),
      )) {
        result.set(nestedKey, nestedValue);
      }
    }
  }

  return Object.fromEntries(result);
};

// ── w:t node rewriting ───────────────────────────────────

// ── OOXML block-level tag names ──────────────────────────

/** WordprocessingML local names the loop engine treats as block units. */
const TAG = {
  paragraph: "p",
  table: "tbl",
  row: "tr",
  cell: "tc",
} as const;

// ── Deep clone for slimdom nodes ─────────────────────────

const cloneElement = (
  el: slimdom.Element,
  doc: slimdom.Document,
): slimdom.Element => doc.importNode(el, true);

/**
 * Paragraphs contained in a block-level unit, in document order. A unit that
 * *is* a `w:p` yields itself (`getElementsByTagNameNS` returns descendants
 * only); a `w:tbl` (or any container) yields its descendant paragraphs.
 */
const paragraphsInUnit = (unit: slimdom.Element): slimdom.Element[] =>
  unit.localName === TAG.paragraph && unit.namespaceURI === W_NS
    ? [unit]
    : [...unit.getElementsByTagNameNS(W_NS, TAG.paragraph)];

/** Paragraphs contained in a sequence of block units, in document order. */
const paragraphsInUnits = (
  units: readonly slimdom.Element[],
): slimdom.Element[] => units.flatMap(paragraphsInUnit);

/**
 * Prune an `{% if %}` block by block-level UNIT (paragraphs AND whole tables),
 * keeping only the winning branch's content units. Applies only when the block's
 * opener/closer (and the winning branch's delimiters) are block-level siblings
 * of one parent — the common case for a body-level or loop-body `{% if %}`. The
 * unit walk removes every sibling in the opener…closer range that is not part of
 * the winning branch, so a losing branch's `w:tbl` is removed with it (a
 * paragraph-only removal would leave the table shell). Returns `false` without
 * mutating when the placement is not a clean block-level sibling run, so the
 * caller can fall back to paragraph-index removal.
 */
const pruneIfBlockUnits = (
  paragraphs: readonly slimdom.Element[],
  firstP: slimdom.Element,
  lastP: slimdom.Element,
  winningBranch: IfBranch | null,
): boolean => {
  const parent = firstP.parentNode;
  if (!parent || !isElement(parent) || lastP.parentNode !== parent) {
    return false;
  }

  const keep = new Set<slimdom.Node>();
  if (winningBranch) {
    // `contentStart` is the paragraph index just after the branch's opening
    // directive, so `contentStart - 1` is that directive; `contentEnd` is the
    // branch's closing directive (the next elseif/else/endif).
    const branchOpenP = paragraphs[winningBranch.contentStart - 1];
    const branchCloseP = paragraphs[winningBranch.contentEnd];
    if (
      !branchOpenP ||
      !branchCloseP ||
      branchOpenP.parentNode !== parent ||
      branchCloseP.parentNode !== parent
    ) {
      return false;
    }
    for (
      let n: slimdom.Node | null = branchOpenP.nextSibling;
      n && n !== branchCloseP;
      n = n.nextSibling
    ) {
      keep.add(n);
    }
  }

  const toRemove: slimdom.Node[] = [];
  for (let n: slimdom.Node | null = firstP; n; n = n.nextSibling) {
    if (!keep.has(n)) {
      toRemove.push(n);
    }
    if (n === lastP) {
      break;
    }
  }
  for (const n of toRemove) {
    removeBlockUnit(n);
  }
  return true;
};

type PruneIfRowOptions = {
  firstDirective: number;
  lastDirective: number;
  paragraphs: readonly slimdom.Element[];
  row: slimdom.Element;
  winningBranch: IfBranch | null;
};

/**
 * Prune an `{% if %}` block whose directive paragraphs are confined to one
 * `w:tr`, mirroring the each row-repeat: the ROW is the unit. With no winning
 * branch the whole row goes, including cells the markers do not span — an
 * author who conditions a row conditions the row, not a fragment of it, which
 * is what a bilingual row (one scope item per row, one language per cell)
 * means. A winning branch keeps the row and removes every paragraph of the
 * block that is not its content, wherever in the row it sits: the directive
 * paragraphs and the losing branches. Paragraphs between the opener's cell and
 * the closer's cell belong to the block by document order, so an opener in the
 * first cell and a closer in the last condition the row's whole content.
 */
const pruneIfRow = ({
  firstDirective,
  lastDirective,
  paragraphs,
  row,
  winningBranch,
}: PruneIfRowOptions): void => {
  if (!winningBranch) {
    removeBlockUnit(row);
    return;
  }
  // `contentStart` is the first paragraph after the winning branch's opening
  // directive; `contentEnd` is its closing directive (the next
  // elseif/else/endif), so the kept range is half-open.
  for (let j = lastDirective; j >= firstDirective; j--) {
    if (j >= winningBranch.contentStart && j < winningBranch.contentEnd) {
      continue;
    }
    const p = paragraphs[j];
    if (p) {
      removeBlockUnit(p);
    }
  }
};

// ── Main processor ───────────────────────────────────────

type ProcessResult = {
  patchValues: Record<string, RichPatchValue>;
  errors: TemplateStructureError[];
};

export type InlineIterationTextOptions = {
  text: string;
  values: Record<string, unknown>;
  row: Record<string, unknown>;
  alias: string;
  arrayPath: string;
  loop: ReturnType<typeof loopContext>;
};

export type DirectiveProcessingContext = {
  scopeInlineText?:
    ((options: InlineIterationTextOptions) => string) | undefined;
  inlineDataByParagraph: Map<slimdom.Element, Record<string, unknown>>;
  inlineClauseScopes: Map<
    string,
    { patchKey: string; values: Record<string, unknown> }
  >;
  clauseScopeMode: "collect" | "ignore";
  nextEachExpansionId: () => number;
};

export const createDirectiveProcessingContext =
  (): DirectiveProcessingContext => {
    let eachExpansionId = 0;
    return {
      inlineDataByParagraph: new Map(),
      inlineClauseScopes: new Map(),
      clauseScopeMode: "ignore",
      nextEachExpansionId: () => {
        const current = eachExpansionId;
        eachExpansionId += 1;
        return current;
      },
    };
  };

/**
 * Process block directives in a DOCX body element.
 *
 * Mutates the DOM: removes false conditional branches,
 * expands loops, and strips directive paragraphs.
 *
 * Returns flattened patch values for loop-expanded
 * placeholders and any structural errors.
 */
type ProcessBlockDirectivesOptions = {
  conditionValues?: Record<string, string> | undefined;
  namedConditions?: NamedCondition[] | undefined;
  processingContext?: DirectiveProcessingContext;
};

export const processBlockDirectives = (
  body: slimdom.Element,
  data: TemplateData,
  {
    conditionValues,
    namedConditions,
    processingContext = createDirectiveProcessingContext(),
  }: ProcessBlockDirectivesOptions = {},
): ProcessResult => {
  const allErrors: TemplateStructureError[] = [];

  // Row-form markers become own-paragraph markers before anything scans, so
  // every rule below (row repeat, row condition, straddling errors) sees one
  // placement. Discovery normalizes the same way, so the two agree on what a
  // table row declares.
  normalizeRowBlockMarkers(body);

  // Flatten top-level nested objects for value substitution.
  const patchValues = flattenTemplateData(data);

  // Context for condition/loop evaluation: `data` overlaid with the raw
  // (pre-format) values of any field a fill step rewrote to a display string
  // (today: date fields, see CONDITION_RAW_VALUES). Overlay keys are exact
  // dotted field paths, which `resolvePath` prefers over the nested walk, so
  // `{% if signing_date > "2028-01-01" %}` compares the ISO value while
  // substitution still uses the localized text in `data`/`patchValues`. Plain
  // `data` when there is no overlay keeps the prior behavior untouched.
  const conditionData: Record<string, unknown> =
    conditionValues && Object.keys(conditionValues).length > 0
      ? { ...data, ...conditionValues }
      : data;

  const process = (
    bodyEl: slimdom.Element,
    contextData: Record<string, unknown>,
  ): void => {
    // Iterate until no more directives remain. Each pass
    // resolves top-level blocks; nested blocks that were
    // inside a kept branch become top-level in the next pass.
    for (let pass = 0; pass < MAX_BLOCK_NESTING; pass++) {
      // One snapshot per pass, shared by the scan and every block parsed from
      // it. Re-fetching per block would resolve a block's indices against a
      // list a SIBLING block already mutated: a row-confined block removes a
      // whole row (a false `{% if %}`, a zero-item row repeat), which deletes
      // paragraphs the pass had already indexed and shifts every later
      // position, so the next block's stale indices would land on unrelated
      // content after the table. Element references survive that: a sibling
      // whose paragraphs went with the row resolves to detached nodes, where
      // its removals change nothing.
      const paragraphs = bodyParagraphs(bodyEl);
      const directives = scanDirectivesInParagraphs(paragraphs);
      if (directives.length === 0) {
        return;
      }

      const { blocks, errors } = parseBlockTree(directives);
      // `paragraphs` carries the marker paragraphs normalization hoisted out of
      // a table row's cells; a reported position must name the paragraph the
      // author wrote.
      const authoredIndices = authoredParagraphIndices(paragraphs);
      for (const error of errors) {
        allErrors.push({
          ...error,
          paragraphIndex:
            authoredIndices[error.paragraphIndex] ?? error.paragraphIndex,
        });
      }

      if (blocks.length === 0) {
        return;
      }

      // Process blocks in reverse document order so an expansion's inserted
      // paragraphs never sit between an earlier block's markers.
      const sortedBlocks = [...blocks].toSorted((a, b) => {
        const aStart = a.directiveParagraphs[0] ?? 0;
        const bStart = b.directiveParagraphs[0] ?? 0;
        return bStart - aStart;
      });

      for (const block of sortedBlocks) {
        if (block.kind === "if") {
          processIfBlock(paragraphs, block, contextData, namedConditions);
        } else {
          processLoopBlock(bodyEl, paragraphs, block, contextData);
        }
      }
    }

    // Passes exhausted — report remaining directives
    const remaining = scanBlockDirectives(bodyEl);
    if (remaining.length > 0) {
      const first = remaining[0];
      if (first) {
        const authoredIndices = authoredParagraphIndices(
          bodyParagraphs(bodyEl),
        );
        allErrors.push({
          message: `Template nesting too deep: ${remaining.length} unresolved directive(s) after ${MAX_BLOCK_NESTING} passes`,
          paragraphIndex:
            authoredIndices[first.paragraphIndex] ?? first.paragraphIndex,
          directive: "MAX_PASSES exceeded",
        });
      }
    }
  };

  const processIfBlock = (
    paragraphs: readonly slimdom.Element[],
    block: IfBlock,
    contextData: Record<string, unknown>,
    conditions?: NamedCondition[],
  ): void => {
    // Find the winning branch
    let winningBranch: IfBranch | null = null;
    for (const branch of block.branches) {
      if (branch.condition === "") {
        // else branch — always wins
        winningBranch = branch;
        break;
      }
      if (evaluateCondition(branch.condition, contextData, conditions)) {
        winningBranch = branch;
        break;
      }
    }

    // Collect all paragraph indices in this block
    const firstDirective = block.directiveParagraphs[0] ?? 0;
    // directiveParagraphs always has opening + closing entries
    const lastDirective = block.directiveParagraphs.at(-1) ?? 0;

    const firstP = paragraphs[firstDirective];
    const lastP = paragraphs[lastDirective];

    if (firstP && lastP) {
      const openerRow = ancestorByLocalName(firstP, TAG.row);
      const closerRow = ancestorByLocalName(lastP, TAG.row);
      const markerParagraphs: slimdom.Element[] = [];
      for (const index of block.directiveParagraphs) {
        const marker = paragraphs[index];
        if (marker) {
          markerParagraphs.push(marker);
        }
      }
      const allMarkersShareOpenerRow =
        markerParagraphs.length === block.directiveParagraphs.length &&
        markerParagraphs.every(
          (marker) => ancestorByLocalName(marker, TAG.row) === openerRow,
        );

      // Row condition: every directive paragraph sits in one `w:tr`, so the
      // row is the unit. A nested table may place a branch marker between the
      // opener and closer in document order while its nearest row differs.
      if (openerRow && openerRow === closerRow && allMarkersShareOpenerRow) {
        pruneIfRow({
          firstDirective,
          lastDirective,
          paragraphs,
          row: openerRow,
          winningBranch,
        });
        return;
      }

      // Ambiguous: one marker inside a row and the other outside it, or the two
      // in different rows. Reject rather than emit corrupt XML, exactly as the
      // each family does.
      if (openerRow || closerRow) {
        reportAmbiguousPlacement({
          directive: `{% if ${block.branches[0]?.condition ?? ""} %}`,
          markerParagraphs,
          markers: "{% if %} and {% endif %}",
          paragraphs,
          paragraphIndex: firstDirective,
        });
        return;
      }

      // Preferred path outside tables: when the block's directive paragraphs are
      // block-level siblings (share one parent), prune by block-level UNIT so a
      // losing branch's whole tables (`w:tbl`) are removed too, not just its
      // paragraphs. This mirrors the each-loop's block-unit treatment (see
      // expandBlock); without it a two-table `{% if %}/{% else %}` variant would
      // leave the losing branch's empty table shell behind. Falls through to the
      // paragraph-index removal below for a degenerate placement where the
      // directive paragraphs do not share a block-level parent.
      if (pruneIfBlockUnits(paragraphs, firstP, lastP, winningBranch)) {
        return;
      }
    }

    // We need to remove everything from firstDirective to
    // lastDirective, then insert the winning branch's content.

    if (winningBranch) {
      // Content paragraphs to keep
      const keepStart = winningBranch.contentStart;
      const keepEnd = winningBranch.contentEnd;

      // Remove from lastDirective down to keepEnd (reverse)
      for (let j = lastDirective; j >= keepEnd; j--) {
        const p = paragraphs[j];
        if (p) {
          removeBlockUnit(p);
        }
      }

      // Remove from keepStart-1 down to firstDirective
      for (let j = keepStart - 1; j >= firstDirective; j--) {
        const p = paragraphs[j];
        if (p) {
          removeBlockUnit(p);
        }
      }
    } else {
      // No branch matched — remove all paragraphs in range
      for (let j = lastDirective; j >= firstDirective; j--) {
        const p = paragraphs[j];
        if (p) {
          removeBlockUnit(p);
        }
      }
    }
  };

  // Build a loop iteration's evaluation context: `contextData` overlaid with
  // the item's own fields, the item under its array name and under the loop
  // alias (so `{% for f in alias.sub %}` resolves), and the row's raw
  // (pre-format) date overlay.
  type LoopScope = {
    declaredPath: string;
    identity: string;
    valuePath: string;
  };

  const loopScopeByContext = new WeakMap<
    Record<string, unknown>,
    ReadonlyMap<string, LoopScope>
  >();

  type BuildItemContextOptions = {
    alias: string;
    arrayPath: string;
    contextData: Record<string, unknown>;
    item: unknown;
    itemCount: number;
    itemIdx: number;
    scope: LoopScope;
  };

  type RegisterContextAliasesOptions = {
    context: Record<string, unknown>;
    path: string;
    value: unknown;
  };

  const registerContextAliases = ({
    context,
    path,
    value,
  }: RegisterContextAliasesOptions): void => {
    Object.defineProperty(context, path, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    if (Array.isArray(value) || !isRecord(value) || isRichPatchValue(value)) {
      return;
    }
    for (const [field, nestedValue] of Object.entries(value)) {
      registerContextAliases({
        context,
        path: `${path}.${field}`,
        value: nestedValue,
      });
    }
  };

  type RegisterNestedLoopScopesOptions = {
    item: Record<string, unknown>;
    itemContext: Record<string, unknown>;
    itemIdx: number;
    nestedLoopScopes: Map<string, LoopScope>;
    scope: LoopScope;
  };

  const registerNestedLoopScopes = ({
    item,
    itemContext,
    itemIdx,
    nestedLoopScopes,
    scope,
  }: RegisterNestedLoopScopesOptions): void => {
    const visit = (value: unknown, relativePath: string): void => {
      if (Array.isArray(value)) {
        const nestedScope = {
          declaredPath: `${scope.declaredPath}.${relativePath}`,
          identity: eachKey(scope.identity, itemIdx, relativePath),
          valuePath: `${scope.valuePath}.${itemIdx}.${relativePath}`,
        } satisfies LoopScope;
        Object.defineProperty(itemContext, nestedScope.identity, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        nestedLoopScopes.set(relativePath, nestedScope);
        nestedLoopScopes.set(nestedScope.declaredPath, nestedScope);
        nestedLoopScopes.set(nestedScope.identity, nestedScope);
        return;
      }
      if (!isRecord(value) || isRichPatchValue(value)) {
        return;
      }
      for (const [field, nestedValue] of Object.entries(value)) {
        visit(nestedValue, `${relativePath}.${field}`);
      }
    };

    for (const [field, value] of Object.entries(item)) {
      visit(value, field);
    }
  };

  const buildItemContext = ({
    alias,
    arrayPath,
    contextData,
    item,
    itemCount,
    itemIdx,
    scope,
  }: BuildItemContextOptions): Record<string, unknown> => {
    let itemContext: Record<string, unknown> = { ...contextData };
    const nestedLoopScopes = new Map<string, LoopScope>();
    // `loop` is the innermost loop's counters, the same values the
    // `{{ loop.* }}` output markers resolve to, so a condition and a printed
    // value inside one iteration cannot disagree.
    itemContext["loop"] = loopContext(itemIdx, itemCount);
    if (isRecord(item)) {
      itemContext = { ...itemContext, ...item, [arrayPath]: item };
      registerContextAliases({
        context: itemContext,
        path: scope.declaredPath,
        value: item,
      });
      registerContextAliases({
        context: itemContext,
        path: alias,
        value: item,
      });
      // A nested `{% for x in arrayPath.sub %}` was rewritten to its per-item key
      // (see rewriteNestedEachExpr); expose the item's arrays under that key so
      // the inner loop resolves them in the recursion. Each scope keeps its
      // generated identity separate from the author-declared path and the
      // indexed input path: rewriting one representation can never erase the
      // other two.
      registerNestedLoopScopes({
        item,
        itemContext,
        itemIdx,
        nestedLoopScopes,
        scope,
      });
      applyRowRawOverlay({
        aliasPaths: [alias, arrayPath, scope.declaredPath],
        index: itemIdx,
        itemContext,
        rawValues: conditionValues,
        valuePath: scope.valuePath,
      });
    } else if (
      typeof item === "string" ||
      typeof item === "number" ||
      typeof item === "boolean"
    ) {
      itemContext["value"] = item;
      // A primitive row has one field, `value`; the alias addresses it the same
      // way the array path does, so `{% if tag.value == "keep" %}` resolves.
      itemContext = {
        ...itemContext,
        [alias]: { value: item },
        [`${alias}.value`]: item,
        [arrayPath]: { value: item },
        [`${arrayPath}.value`]: item,
        [scope.declaredPath]: { value: item },
        [`${scope.declaredPath}.value`]: item,
      };
    }
    if (nestedLoopScopes.size > 0) {
      loopScopeByContext.set(itemContext, nestedLoopScopes);
    }
    return itemContext;
  };

  // Resolve `{{ loop.* }}` (innermost-loop only, via `tokenMask`)
  // and loop-scoped `{{ num("key") }}`/`{{ ref("key") }}` on a copy's content
  // paragraphs. Placeholder rewriting is done separately over whole units.
  const rewriteContentParagraphs = (
    contentParas: readonly slimdom.Element[],
    options: {
      tokenMask: readonly boolean[];
      localNumKeys: ReadonlySet<string>;
      expansionId: number;
      itemIdx: number;
      itemCount: number;
    },
  ): void => {
    for (const [k, cp] of contentParas.entries()) {
      if (options.tokenMask[k]) {
        rewriteIterationTokens(cp, options.itemIdx, options.itemCount);
      }
      if (options.localNumKeys.size > 0) {
        scopeNumberingMarkers(cp, {
          localKeys: options.localNumKeys,
          expansionId: options.expansionId,
          index: options.itemIdx,
        });
      }
    }
  };

  type ReportAmbiguousPlacementOptions = {
    /** The opening directive, verbatim, for the error record. */
    directive: string;
    /** Every marker paragraph of the block, including inner branches. */
    markerParagraphs: readonly slimdom.Element[];
    /** The marker pair named in the message, e.g. `{% if %} and `{% endif %}`. */
    markers: string;
    /** The pass's paragraph snapshot `paragraphIndex` addresses. */
    paragraphs: readonly slimdom.Element[];
    paragraphIndex: number;
  };

  // Clear a straddling block's marker text so the scanner stops treating it as a
  // directive (avoids an unresolved-directive loop), then report the error.
  const reportAmbiguousPlacement = ({
    directive,
    markerParagraphs,
    markers,
    paragraphs,
    paragraphIndex,
  }: ReportAmbiguousPlacementOptions): void => {
    for (const marker of markerParagraphs) {
      rewriteTextNodes(marker, () => "");
    }
    const authoredIndices = authoredParagraphIndices(paragraphs);
    allErrors.push({
      message: `${markers} must sit in the same table row or share a block-level parent; a marker pair that straddles a table boundary is not supported`,
      paragraphIndex: authoredIndices[paragraphIndex] ?? paragraphIndex,
      directive,
    });
  };

  // Row-repeat: the opener/closer confined to one `w:tr`. Clone the row per
  // item, strip the marker paragraphs, and rewrite per item.
  type ExpandRowOptions = {
    block: LoopBlock;
    closerP: slimdom.Element;
    contextData: Record<string, unknown>;
    doc: slimdom.Document;
    items: readonly unknown[];
    loopIdentity: string;
    openerP: slimdom.Element;
    row: slimdom.Element;
    scope: LoopScope;
  };

  const expandRow = ({
    block,
    closerP,
    contextData,
    doc,
    items,
    loopIdentity,
    openerP,
    row,
    scope,
  }: ExpandRowOptions): void => {
    const tbl = row.parentNode;
    if (!tbl || !isElement(tbl)) {
      return;
    }

    const rowParas = [...row.getElementsByTagNameNS(W_NS, TAG.paragraph)];
    const openerOrdinal = rowParas.indexOf(openerP);
    const closerOrdinal = rowParas.indexOf(closerP);
    const isMarker = (i: number): boolean =>
      i === openerOrdinal || i === closerOrdinal;
    const contentParas = rowParas.filter((_, i) => !isMarker(i));

    const tokenMask = directEachBodyMask(contentParas);
    const localNumKeys = collectNumKeys(contentParas);
    const expansionId = processingContext.nextEachExpansionId();

    const finalRows: slimdom.Element[] = [];
    for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
      const item = items[itemIdx];
      const clonedRow = cloneElement(row, doc);
      const clonedParas = [
        ...clonedRow.getElementsByTagNameNS(W_NS, TAG.paragraph),
      ];

      const openerClone = clonedParas[openerOrdinal];
      const closerClone = clonedParas[closerOrdinal];
      if (openerClone) {
        removeBlockUnit(openerClone);
      }
      if (closerClone && closerClone !== openerClone) {
        removeBlockUnit(closerClone);
      }

      const clonedContentParas = clonedParas.filter((_, i) => !isMarker(i));
      rewriteEachPlaceholders(clonedContentParas, {
        alias: block.alias,
        arrayPath: block.arrayPath,
        index: itemIdx,
        loopIdentity,
      });
      rewriteNestedEachExpr(clonedContentParas, {
        alias: block.alias,
        arrayPath: block.arrayPath,
        index: itemIdx,
        loopIdentity,
      });
      rewriteContentParagraphs(clonedContentParas, {
        tokenMask,
        localNumKeys,
        expansionId,
        itemIdx,
        itemCount: items.length,
      });
      registerLoopItemPatchValues(patchValues, item, loopIdentity, itemIdx);

      const itemContext = buildItemContext({
        alias: block.alias,
        arrayPath: block.arrayPath,
        contextData,
        item,
        itemCount: items.length,
        itemIdx,
        scope,
      });
      for (const paragraph of clonedContentParas) {
        processingContext.inlineDataByParagraph.set(paragraph, itemContext);
      }

      const hasNested = clonedContentParas.some((p) =>
        DIRECTIVE_RE.test(paragraphText(p)),
      );
      if (hasNested) {
        const tempBody = doc.createElementNS(W_NS, "w:body");
        const tempTbl = doc.createElementNS(W_NS, "w:tbl");
        tempBody.append(tempTbl);
        tempTbl.append(clonedRow);
        process(tempBody, itemContext);
        for (const child of [...tempTbl.childNodes]) {
          if (isElement(child)) {
            finalRows.push(child);
          }
        }
      } else {
        finalRows.push(clonedRow);
      }
    }

    // Insert before the template row, then drop it through the shared removal:
    // zero items leaves the table without rows, and a `w:tbl` with no `w:tr` is
    // as invalid as an empty `w:tc`.
    for (const r of finalRows) {
      tbl.insertBefore(r, row);
    }
    removeBlockUnit(row);
  };

  // Block repeat: opener/closer are block-level siblings. Clone every block
  // child (w:p AND w:tbl) between them as a unit per item.
  type ExpandBlockOptions = Omit<ExpandRowOptions, "row">;

  const expandBlock = ({
    block,
    closerP,
    contextData,
    doc,
    items,
    loopIdentity,
    openerP,
    scope,
  }: ExpandBlockOptions): void => {
    const parent = openerP.parentNode;
    if (!parent || !isElement(parent)) {
      return;
    }

    const contentUnits: slimdom.Element[] = [];
    for (
      let n: slimdom.Node | null = openerP.nextSibling;
      n && n !== closerP;
      n = n.nextSibling
    ) {
      if (isElement(n)) {
        contentUnits.push(n);
      }
    }

    const contentParas = paragraphsInUnits(contentUnits);
    const tokenMask = directEachBodyMask(contentParas);
    const localNumKeys = collectNumKeys(contentParas);
    const expansionId = processingContext.nextEachExpansionId();

    const finalUnits: slimdom.Element[] = [];
    for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
      const item = items[itemIdx];
      const clones = contentUnits.map((u) => cloneElement(u, doc));
      const clonedParas = paragraphsInUnits(clones);

      rewriteEachPlaceholders(clonedParas, {
        alias: block.alias,
        arrayPath: block.arrayPath,
        index: itemIdx,
        loopIdentity,
      });
      rewriteNestedEachExpr(clonedParas, {
        alias: block.alias,
        arrayPath: block.arrayPath,
        index: itemIdx,
        loopIdentity,
      });
      rewriteContentParagraphs(clonedParas, {
        tokenMask,
        localNumKeys,
        expansionId,
        itemIdx,
        itemCount: items.length,
      });
      registerLoopItemPatchValues(patchValues, item, loopIdentity, itemIdx);

      const itemContext = buildItemContext({
        alias: block.alias,
        arrayPath: block.arrayPath,
        contextData,
        item,
        itemCount: items.length,
        itemIdx,
        scope,
      });
      for (const paragraph of clonedParas) {
        processingContext.inlineDataByParagraph.set(paragraph, itemContext);
      }

      const hasNested = clonedParas.some((p) =>
        DIRECTIVE_RE.test(paragraphText(p)),
      );
      if (hasNested) {
        const tempBody = doc.createElementNS(W_NS, "w:body");
        for (const clone of clones) {
          tempBody.append(clone);
        }
        process(tempBody, itemContext);
        for (const child of [...tempBody.childNodes]) {
          if (isElement(child)) {
            finalUnits.push(child);
          }
        }
      } else {
        pushEach(finalUnits, clones);
      }
    }

    // Insertion reference captured before removal; it sits after closerP and
    // survives removing the opener…closer range.
    const insertionRef = closerP.nextSibling;
    const toRemove: slimdom.Node[] = [];
    for (let n: slimdom.Node | null = openerP; n; n = n.nextSibling) {
      toRemove.push(n);
      if (n === closerP) {
        break;
      }
    }
    for (const n of toRemove) {
      parent.removeChild(n);
    }

    for (const u of finalUnits) {
      if (insertionRef) {
        parent.insertBefore(u, insertionRef);
      } else {
        parent.append(u);
      }
    }
  };

  const processLoopBlock = (
    bodyEl: slimdom.Element,
    paragraphs: readonly slimdom.Element[],
    block: LoopBlock,
    contextData: Record<string, unknown>,
  ): void => {
    const arrayData = resolvePath(block.arrayPath, contextData);
    const items = isUnknownArray(arrayData) ? arrayData : [];
    const scope = loopScopeByContext.get(contextData)?.get(block.arrayPath) ?? {
      declaredPath: block.arrayPath,
      identity: block.arrayPath,
      valuePath: block.arrayPath,
    };
    const loopIdentity = scope.identity;

    const doc = bodyEl.ownerDocument;
    if (!doc) {
      return;
    }

    // SAFETY: directiveParagraphs always has opening + closing entries.
    const openingIdx = block.directiveParagraphs[0] ?? 0;
    const closingIdx = block.directiveParagraphs.at(-1) ?? 0;
    const openerP = paragraphs[openingIdx];
    const closerP = paragraphs[closingIdx];
    if (!openerP || !closerP) {
      return;
    }

    const openerRow = ancestorByLocalName(openerP, TAG.row);
    const closerRow = ancestorByLocalName(closerP, TAG.row);

    // Row-repeat: both markers confined to the same table row.
    if (openerRow && openerRow === closerRow) {
      expandRow({
        block,
        closerP,
        contextData,
        doc,
        items,
        loopIdentity,
        openerP,
        row: openerRow,
        scope,
      });
      return;
    }

    // Ambiguous: one marker in a row and the other outside it, the two in
    // different rows, or non-sibling block-level markers. Reject rather than
    // emit corrupt XML.
    if (openerRow || closerRow || openerP.parentNode !== closerP.parentNode) {
      reportAmbiguousPlacement({
        directive: `{% for ${block.alias} in ${block.arrayPath} %}`,
        markerParagraphs: [openerP, closerP],
        markers: "{% for %} and {% endfor %}",
        paragraphs,
        paragraphIndex: openingIdx,
      });
      return;
    }

    expandBlock({
      block,
      closerP,
      contextData,
      doc,
      items,
      loopIdentity,
      openerP,
      scope,
    });
  };

  process(body, conditionData);

  return { patchValues, errors: allErrors };
};

// ── Loop-expansion helpers ───────────────────────────────

/** The `loop` object one iteration exposes to conditions, mirroring the
 *  `{{ loop.* }}` output markers. */
export const loopContext = (
  index: number,
  count: number,
): Record<LoopProperty, number | boolean> => ({
  index: index + 1,
  index0: index,
  first: index === 0,
  last: index === count - 1,
  length: count,
});

/** Generate the synthetic patch key for a loop-expanded field. */
export const eachKey = (
  arrayPath: string,
  index: number,
  field: string,
): string => `__each_${arrayPath}_${index}_${field}`;

/** Register every loop-item shape supported by the template input contract. */
export const registerLoopItemPatchValues = (
  patchValues: Record<string, RichPatchValue>,
  item: unknown,
  arrayPath: string,
  itemIdx: number,
): void => {
  if (isRecord(item)) {
    registerItemPatchValues({
      patchValues,
      item,
      arrayPath,
      itemIdx,
      prefix: "",
    });
    return;
  }
  if (
    typeof item !== "string" &&
    typeof item !== "number" &&
    typeof item !== "boolean"
  ) {
    return;
  }

  const value = String(item);
  Object.defineProperties(
    patchValues,
    Object.getOwnPropertyDescriptors({
      [`__each_${arrayPath}_${itemIdx}`]: value,
      [eachKey(arrayPath, itemIdx, "value")]: value,
    }),
  );
};

type RegisterItemPatchValuesOptions = {
  patchValues: Record<string, RichPatchValue>;
  item: Record<string, unknown>;
  arrayPath: string;
  itemIdx: number;
  prefix: string;
};

/**
 * Recursively register patch values for an array item,
 * flattening nested objects into dot-joined keys so that
 * deep paths like `{{sellers.address.city}}` resolve.
 */
const registerItemPatchValues = ({
  patchValues,
  item,
  arrayPath,
  itemIdx,
  prefix,
}: RegisterItemPatchValuesOptions): void => {
  for (const [field, value] of Object.entries(item)) {
    const fullField = prefix ? `${prefix}.${field}` : field;
    const key = eachKey(arrayPath, itemIdx, fullField);
    if (isRichPatchValue(value)) {
      Object.defineProperty(patchValues, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else if (typeof value === "number" || typeof value === "boolean") {
      Object.defineProperty(patchValues, key, {
        value: String(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else if (Array.isArray(value)) {
      // Arrays inside items are not expanded
    } else if (isRecord(value)) {
      registerItemPatchValues({
        patchValues,
        item: value,
        arrayPath,
        itemIdx,
        prefix: fullField,
      });
    }
  }
};

/** Apply `rewrite` to every `w:t` text node under `root`. */
const rewriteTextNodes = (
  root: slimdom.Element,
  rewrite: (text: string) => string,
): void => {
  const walk = (node: slimdom.Node) => {
    if (!isElement(node)) {
      return;
    }
    if (node.localName === "t" && node.namespaceURI === W_NS) {
      const text = node.textContent ?? "";
      const rewritten = rewrite(text);
      if (rewritten !== text) {
        node.textContent = rewritten;
      }
      return;
    }
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(root);
};

/**
 * Rewrite `{{ alias.field }}` (and the array path it aliases) →
 * `{{__each_arrayPath_N_field}}` in a plain text string. Shared with the
 * inline-loop expander so both passes rewrite item field references
 * identically.
 */
export const rewriteEachPlaceholdersInText = (
  text: string,
  arrayPath: string,
  index: number,
  alias: string = arrayPath,
): string =>
  rewriteEachPlaceholdersWithIdentity(text, {
    alias,
    arrayPath,
    index,
    loopIdentity: arrayPath,
  });

type RewriteEachPlaceholdersOptions = {
  /** The loop variable the author wrote in `{% for alias in path %}`. */
  alias: string;
  arrayPath: string;
  index: number;
  loopIdentity: string;
  shadowedAliases?: ReadonlySet<string>;
};

/** Inline loop aliases bind after the opener and end at their own closer. */
const inlineLoopScopes = (text: string) => {
  const aliases: (string | null)[] = [];
  const scopes: { offset: number; aliases: ReadonlySet<string> }[] = [];
  for (const span of text.matchAll(markerPattern())) {
    const statement = span.groups?.["statement"];
    if (statement === undefined) {
      continue;
    }
    const inner = statement.trim();
    const marker = classifyMarker(inner, "statement");
    if (marker?.kind === "for" || /^for(?:\s|$)/u.test(inner)) {
      aliases.push(marker?.kind === "for" ? marker.alias : null);
    } else if (marker?.kind === "endfor") {
      aliases.pop();
    } else {
      continue;
    }
    scopes.push({
      offset: span.index + span[0].length,
      aliases: new Set(aliases.filter((alias) => alias !== null)),
    });
  }
  return scopes;
};

const isInlineAliasBound = (
  scopes: ReturnType<typeof inlineLoopScopes>,
  offset: number,
  alias: string,
) =>
  scopes.findLast((scope) => scope.offset <= offset)?.aliases.has(alias) ??
  false;

const eachPlaceholderRanges = (
  text: string,
  {
    alias,
    arrayPath,
    index,
    loopIdentity,
    shadowedAliases,
  }: RewriteEachPlaceholdersOptions,
) => {
  const visibleHeads = [...new Set([alias, arrayPath])].filter(
    (head) => !shadowedAliases?.has(head),
  );
  if (visibleHeads.length === 0) {
    return [];
  }
  const heads = visibleHeads.map(escapeRegExp).join("|");
  const re = new RegExp(
    `\\{\\{\\s*(?:${heads})\\.(?<field>[.\\p{L}\\p{N}_-]+)\\s*(?:\\|${MARKER_OUTPUT_BODY})?\\}\\}`,
    "gu",
  );
  const scopes = inlineLoopScopes(text);
  return [...text.matchAll(re)]
    .filter((match) => {
      const head = match[0].slice(2).trimStart().split(".").at(0);
      return (
        head !== undefined && !isInlineAliasBound(scopes, match.index, head)
      );
    })
    .map((match) => {
      const field = match.groups?.["field"];
      if (field === undefined) {
        return panic("Loop placeholder matched without a field");
      }
      return {
        start: match.index,
        end: match.index + match[0].length,
        value: `{{${eachKey(loopIdentity, index, field)}}}`,
      };
    });
};

const rewriteEachPlaceholdersWithIdentity = (
  text: string,
  options: RewriteEachPlaceholdersOptions,
): string => {
  let result = "";
  let cursor = 0;
  for (const range of eachPlaceholderRanges(text, options)) {
    result += text.slice(cursor, range.start) + range.value;
    cursor = range.end;
  }
  return result + text.slice(cursor);
};

/** Visit each paragraph using the aliases already bound by enclosing loops. */
const visitNestedLoopScopes = (
  paragraphs: readonly slimdom.Element[],
  visit: (
    paragraph: slimdom.Element,
    nestedAliases: ReadonlySet<string>,
  ) => void,
): void => {
  const nestedAliases: (string | null)[] = [];
  for (const paragraph of paragraphs) {
    const directive = DIRECTIVE_RE.exec(paragraphSpanText(paragraph));
    const tag = directive?.groups?.["tag"];
    const expression = directive?.groups?.["expr"];
    const marker =
      tag === undefined || expression === undefined
        ? null
        : classifyMarker(`${tag} ${expression}`, "statement");
    // A loop's source belongs to its enclosing scope, before its alias binds.
    visit(paragraph, new Set(nestedAliases.filter((alias) => alias !== null)));
    if (marker?.kind === "for" || tag === "for") {
      nestedAliases.push(marker?.kind === "for" ? marker.alias : null);
    }
    if (marker?.kind === "endfor") {
      nestedAliases.pop();
    }
  }
};

/** Keep authored runs intact when a scoped replacement fits in one text node. */
const replaceScopedParagraphRanges = (
  paragraph: slimdom.Element,
  ranges: readonly { start: number; end: number; value: string }[],
): void => {
  if (ranges.length === 0) {
    return;
  }
  let offset = 0;
  const spans = [...paragraph.getElementsByTagNameNS(W_NS, "t")].map((node) => {
    const text = node.textContent ?? "";
    const start = offset;
    offset += text.length;
    return { node, text, start, end: offset };
  });

  // Two-pointer containment check + grouping: ranges are non-overlapping and
  // sorted by `start`, and spans are contiguous and sorted by `start`.
  const rangesBySpan = new Map<number, (typeof ranges)[number][]>();
  let spanIndex = 0;
  for (const range of ranges) {
    while (spanIndex < spans.length) {
      const candidate = spans[spanIndex];
      if (candidate !== undefined && candidate.end < range.start) {
        spanIndex += 1;
        continue;
      }
      if (
        candidate !== undefined &&
        candidate.end === range.start &&
        range.end > range.start
      ) {
        spanIndex += 1;
        continue;
      }
      break;
    }
    const span = spans[spanIndex];
    if (
      span === undefined ||
      range.start < span.start ||
      range.end > span.end
    ) {
      replaceParagraphTextRanges(paragraph, ranges);
      return;
    }
    const bucket = rangesBySpan.get(spanIndex);
    if (bucket === undefined) {
      rangesBySpan.set(spanIndex, [range]);
    } else {
      bucket.push(range);
    }
  }

  for (const [index, spanRanges] of rangesBySpan) {
    const span = spans[index];
    if (span === undefined) {
      continue;
    }
    let text = "";
    let cursor = 0;
    for (const range of spanRanges) {
      text += span.text.slice(cursor, range.start - span.start) + range.value;
      cursor = range.end - span.start;
    }
    span.node.textContent = text + span.text.slice(cursor);
  }
};

/** Rewrite loop output markers across Word run boundaries. */
const rewriteEachPlaceholders = (
  paragraphs: readonly slimdom.Element[],
  options: RewriteEachPlaceholdersOptions,
): void => {
  visitNestedLoopScopes(paragraphs, (paragraph, nestedAliases) => {
    const text = paragraphSpanText(paragraph);
    const scopedOptions = {
      ...options,
      shadowedAliases: nestedAliases,
    };
    const ranges = eachPlaceholderRanges(text, scopedOptions);
    replaceScopedParagraphRanges(paragraph, ranges);
  });
};

/**
 * Rewrite a nested loop opener `{% for f in alias.sub %}` → `{% for f in
 * __each_arrayPath_N_sub %}` so the inner loop, expanded in a later per-item
 * recursion, resolves against the outer item's array (registered under the same
 * key in the iteration context) and its synthetic keys stay unique per outer
 * item. Unprefixed nested loops (`{% for x in other %}`) are left untouched and
 * resolve through the item context by name. Filters on the nested path
 * configure that array, so they are carried over to the rewritten opener
 * instead of ending the match.
 */
const rewriteNestedEachExpr = (
  paragraphs: readonly slimdom.Element[],
  { alias, arrayPath, index, loopIdentity }: RewriteEachPlaceholdersOptions,
): void => {
  visitNestedLoopScopes(paragraphs, (paragraph, nestedAliases) => {
    const visibleHeads = [...new Set([alias, arrayPath])].filter(
      (head) => !nestedAliases.has(head),
    );
    if (visibleHeads.length === 0) {
      return;
    }
    const heads = visibleHeads.map(escapeRegExp).join("|");
    const re = new RegExp(
      `(\\{%(?:tr|p)?\\s*for\\s+[\\p{L}_][\\p{L}\\p{N}_-]*\\s+in\\s+)(?:${heads})\\.([.\\p{L}\\p{N}_-]+)((?:\\s*\\|${MARKER_STATEMENT_BODY})?\\s*%\\})`,
      "gu",
    );
    const text = paragraphSpanText(paragraph);
    const scopes = inlineLoopScopes(text);
    const ranges = [...text.matchAll(re)]
      .filter((match) => {
        const sourceHead = match[0]
          .slice((match[1] ?? "").length)
          .split(".")
          .at(0);
        return (
          sourceHead !== undefined &&
          !isInlineAliasBound(scopes, match.index, sourceHead)
        );
      })
      .map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        value: `${match[1] ?? panic("Nested loop source matched without an opener")}${eachKey(loopIdentity, index, match[2] ?? panic("Nested loop source matched without a path"))}${match[3] ?? panic("Nested loop source matched without a closer")}`,
      }));
    if (ranges.length === 0) {
      return;
    }
    replaceScopedParagraphRanges(paragraph, ranges);
  });
};

/**
 * Resolve `{{ loop.* }}` in all `w:t` nodes of a paragraph for the iteration at
 * `index` of a loop with `count` items.
 */
const rewriteIterationTokens = (
  paragraph: slimdom.Element,
  index: number,
  count: number,
): void => {
  rewriteTextNodes(paragraph, (partText) =>
    rewriteIterationTokensInText(partText, index, count),
  );
};

/**
 * For each content paragraph of a loop, whether it belongs *directly* to that
 * loop's body (loop-nesting depth 0) rather than to a nested `{% for %}`. A
 * nested `{% for %}` opener line and its inner paragraphs are depth > 0; the
 * matching `{% endfor %}` line closes back to the enclosing depth. Drives which
 * paragraphs get their `{{ loop.* }}` tokens resolved by this loop.
 */
const directEachBodyMask = (
  paragraphs: readonly slimdom.Element[],
): boolean[] => {
  const mask: boolean[] = [];
  let depth = 0;
  for (const p of paragraphs) {
    const tag = DIRECTIVE_RE.exec(paragraphText(p))?.groups?.["tag"];
    if (tag === "endfor") {
      depth -= 1;
    }
    mask.push(depth === 0);
    if (tag === "for") {
      depth += 1;
    }
  }
  return mask;
};

/**
 * Resolve the per-iteration `{{ loop.* }}` tokens in a plain text string
 * against the iteration at `index` of a loop with `count` items. Shared by the
 * block and inline loop expanders so both resolve iteration tokens identically.
 *
 * Composition: the caller applies this only to text that belongs to the
 * *innermost* enclosing loop (the block expander skips paragraphs nested in an
 * inner `{% for %}`, the inline expander has no nested loops by grammar). An
 * outer loop therefore leaves a nested loop's tokens untouched, and they are
 * resolved when that inner loop expands — so `loop.*` always binds to the
 * closest loop. It also composes with field substitution: `loop.*` and
 * `{{path.field}}` placeholders are disjoint, so the order of the two rewrites
 * does not matter.
 */
const rewriteIterationTokensInText = (
  text: string,
  index: number,
  count: number,
): string =>
  text.replace(loopPattern(), (_match, property: string) =>
    String(loopContext(index, count)[toLoopProperty(property)]),
  );

/** The scanner only matches the five loop properties, so a miss here is a
 *  pattern/grammar drift rather than an author's typo. */
const toLoopProperty = (value: string): LoopProperty => {
  if (
    value === "index" ||
    value === "index0" ||
    value === "first" ||
    value === "last" ||
    value === "length"
  ) {
    return value;
  }
  return panic(`Unknown loop property: ${value}`);
};

// ── Loop-scoped clause numbering ─────────────────────────

/** Collect `{{ num("key") }}` keys appearing in a plain text string. */
export const collectNumKeysInText = (text: string): Set<string> => {
  const keys = new Set<string>();
  for (const match of text.matchAll(numPattern())) {
    const key = match.groups?.["key"];
    if (key !== undefined) {
      keys.add(key);
    }
  }
  return keys;
};

/** Collect `{{ num("key") }}` keys appearing in the given paragraphs. */
const collectNumKeys = (
  paragraphs: readonly slimdom.Element[],
): Set<string> => {
  const keys = new Set<string>();
  for (const p of paragraphs) {
    for (const key of collectNumKeysInText(paragraphText(p))) {
      keys.add(key);
    }
  }
  return keys;
};

/**
 * Namespace for the synthetic per-iteration numbering key. Block and inline
 * loops expand independently but share the document's numbering key space (the
 * raw-XML `applyNumbering` pass runs once over both), so a distinct infix keeps
 * an identical base `@num` key used in both a block and an inline loop from
 * colliding on the same number.
 */
type NumberingScope = "each" | "ieach";

/** Synthetic per-iteration key for a loop-local `@num`/`@ref`. */
const iterationNumKey = (
  key: string,
  scope: NumberingScope,
  expansionId: number,
  index: number,
): string => `${key}__${scope}${expansionId}_${index}`;

type ScopeNumberingOptions = {
  localKeys: ReadonlySet<string>;
  expansionId: number;
  index: number;
  /** Defaults to the block-loop namespace. */
  scope?: NumberingScope;
};

/**
 * Rewrite loop-local `{{ num("Key") }}` / `{{ ref("Key") }}` markers in a plain
 * text string to per-iteration keys so numbering.ts assigns each expanded copy
 * its own number and intra-iteration refs follow it. Only keys present in
 * `localKeys` (those *defined* by a `{{ num("Key") }}` in the loop body) are
 * scoped, so a `ref()` to a shared clause outside the loop still resolves.
 * Shared by the block expander (per `w:t` node) and the inline expander (per
 * rendered span).
 */
export const scopeIterationNumberingInText = (
  text: string,
  { localKeys, expansionId, index, scope = "each" }: ScopeNumberingOptions,
): string => {
  const rewriteSigil = (input: string, fn: "num" | "ref", re: RegExp): string =>
    input.replace(re, (...args: unknown[]) => {
      const match = String(args.at(0));
      const groups = args.at(-1);
      const key =
        typeof groups === "object" && groups !== null && "key" in groups
          ? String(groups.key)
          : "";
      return localKeys.has(key)
        ? `{{ ${fn}("${iterationNumKey(key, scope, expansionId, index)}") }}`
        : match;
    });
  return rewriteSigil(
    rewriteSigil(text, "num", numPattern()),
    "ref",
    refPattern(),
  );
};

/**
 * DOM wrapper over {@link scopeIterationNumberingInText}: rewrite loop-local
 * numbering markers in every `w:t` node of a paragraph. Markers split across
 * runs are out of grammar, matching the raw-XML numbering pass.
 */
const scopeNumberingMarkers = (
  paragraph: slimdom.Element,
  options: ScopeNumberingOptions,
): void => {
  rewriteTextNodes(paragraph, (partText) =>
    scopeIterationNumberingInText(partText, options),
  );
};

// ── Word list-numbering integrity ────────────────────────

/** slimdom can surface `w:` attributes either way; try both. */
const readWAttr = (el: slimdom.Element, name: string): string | null =>
  el.getAttributeNS(W_NS, name) ?? el.getAttribute(`w:${name}`);

/** `w:numId="0"` is the explicit "no numbering" override — always valid. */
const NUM_ID_NONE = "0";

/**
 * Collect `w:numId` values whose definition chain resolves
 * (`w:num` → `w:abstractNum`). Loop expansion clones list
 * paragraphs verbatim, so a numId left dangling in the template
 * would be multiplied across iterations; callers prune those
 * with {@link pruneDanglingNumPr} instead.
 */
export const collectValidNumIds = (
  numberingXml: string | null,
): ReadonlySet<string> => {
  const valid = new Set<string>([NUM_ID_NONE]);
  if (numberingXml === null) {
    return valid;
  }

  const doc = slimdom.parseXmlDocument(numberingXml);
  const abstractIds = new Set<string>();
  for (const abstractNum of doc.getElementsByTagNameNS(W_NS, "abstractNum")) {
    const id = readWAttr(abstractNum, "abstractNumId");
    if (id !== null) {
      abstractIds.add(id);
    }
  }

  for (const num of doc.getElementsByTagNameNS(W_NS, "num")) {
    const numId = readWAttr(num, "numId");
    if (numId === null) {
      continue;
    }
    const abstractRef = num.getElementsByTagNameNS(W_NS, "abstractNumId").at(0);
    const abstractId = abstractRef ? readWAttr(abstractRef, "val") : null;
    if (abstractId !== null && abstractIds.has(abstractId)) {
      valid.add(numId);
    }
  }

  return valid;
};

/**
 * Remove `w:numPr` elements whose `w:numId` has no resolvable
 * numbering definition. Word silently drops the numbering for
 * such paragraphs while other consumers differ; removing the
 * dangling reference makes the filled document render the same
 * everywhere. Valid references are kept untouched so cloned
 * iterations share the original numId (one continuous
 * sequence — see the module doc).
 */
export const pruneDanglingNumPr = (
  body: slimdom.Element,
  validNumIds: ReadonlySet<string>,
): void => {
  for (const numPr of body.getElementsByTagNameNS(W_NS, "numPr")) {
    const numIdEl = numPr.getElementsByTagNameNS(W_NS, "numId").at(0);
    if (!numIdEl) {
      // Style-inherited numbering; nothing to validate here.
      continue;
    }
    const numId = readWAttr(numIdEl, "val");
    if (numId === null || validNumIds.has(numId)) {
      continue;
    }
    numPr.parentNode?.removeChild(numPr);
  }
};
