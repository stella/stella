import { panic } from "better-result";

import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";

import { extractRereadOriginal } from "@/api/lib/case-law/reread-original-extract";
import type {
  Furniture,
  Mark,
  OriginalLine,
} from "@/api/lib/case-law/reread-original-extract";
import { isRecord } from "@/api/lib/type-guards";

type Identity = {
  readonly caseNumber: string;
  readonly caseNumberType: string;
  readonly court: string;
  readonly courtId: string | null;
  readonly sheetNumber: string | null;
  readonly country: string;
  readonly language: string;
  readonly decisionDate: string | null;
  readonly ecli: string | null;
  readonly sourceDocumentId: string | null;
  readonly decisionType: string | null;
  readonly judge: string | null;
};
type DocumentFields = Identity & {
  readonly metadata: Readonly<Record<string, unknown>> | null;
  readonly blocks: readonly Block[];
};
type RereadGateOldRow = DocumentFields & {
  readonly id: string;
  readonly contentHash: string | null;
  readonly sourceRawS3Key: string | null;
  readonly textS3Key: string | null;
  readonly normalizedS3Key: string | null;
  readonly astS3Key: string | null;
  readonly redactedAt: Date | null;
  readonly withdrawnAt: Date | null;
  readonly retiredAt: Date | null;
};
export type RereadGateNewDoc = DocumentFields & {
  readonly contentHash: string;
};
export type EvaluateRereadGateInput = {
  readonly source: string;
  readonly rawKey: string;
  readonly rawBytes: Uint8Array;
  readonly oldRow: RereadGateOldRow;
  readonly newDoc: RereadGateNewDoc;
};
type Preconditions = Omit<EvaluateRereadGateInput, "rawBytes"> & {
  readonly rawHash: string;
};
type Change =
  | "letter_spacing_normalized"
  | "space_before_punctuation_removed"
  | "paragraph_marker_separated"
  | "publisher_note_table"
  | "original_aligned";
type Refusal =
  | "unsupported_original_format"
  | "unknown_page_furniture"
  | "decision_not_live"
  | "missing_old_corpus_keys"
  | "original_text_mismatch"
  | "original_word_boundary_mismatch"
  | "paragraph_number_mismatch"
  | "identity_changed"
  | "block_kind_lost"
  | "heading_lost"
  | "paragraph_flattened"
  | "metadata_key_lost"
  | "inline_mismatch"
  | "table_mismatch"
  | "footnote_mismatch";
export type RereadGateDecision = {
  readonly preconditions: Preconditions;
  readonly furniture: readonly Furniture[];
} & (
  | { readonly type: "allow"; readonly diffClasses: readonly Change[] }
  | { readonly type: "unchanged" }
  | { readonly type: "refuse"; readonly reason: Refusal }
);

function preservesMetadata(before: unknown, after: unknown): boolean {
  const pending: [unknown, unknown][] = [[before, after]];
  for (const [old, next] of pending) {
    if (old === null || old === undefined) {
      continue;
    }
    if (
      next === null ||
      next === undefined ||
      (typeof next === "string" && !next.trim() && Boolean(old))
    ) {
      return false;
    }
    if (Array.isArray(old)) {
      if (!Array.isArray(next) || old.length > next.length) {
        return false;
      }
      for (const [i, item] of old.entries()) {
        pending.push([item, next[i]]);
      }
    } else if (isRecord(old)) {
      if (!isRecord(next)) {
        return false;
      }
      for (const [key, value] of Object.entries(old)) {
        if (!Object.hasOwn(next, key)) {
          return false;
        }
        pending.push([value, next[key]]);
      }
    } else if (typeof old !== typeof next) {
      return false;
    }
  }
  return true;
}

const gap = /[\s\u200b]/u;
const letter = /\p{L}/u;
const punctuation = /[.,;:!?]/u;

// Each candidate is visited once, including runs too short to contract.
// An inline edge can bound a run, but cannot occur inside it.
function letterGaps({ text, edges }: OriginalLine) {
  const allowed = new Set<number>();
  let start = 0;
  while (start < text.length) {
    if (!letter.test(text.charAt(start))) {
      start++;
      continue;
    }
    let end = start + 1;
    while (
      text[end] === " " &&
      letter.test(text.charAt(end + 1)) &&
      !edges.has(end) &&
      !edges.has(end + 1)
    ) {
      end += 2;
    }
    if (
      end - start >= 7 &&
      (start === 0 || edges.has(start) || text.startsWith("  ", start - 2)) &&
      (end === text.length || edges.has(end) || text.startsWith("  ", end))
    ) {
      for (let i = start + 1; i < end; i += 2) {
        allowed.add(i);
      }
    }
    start = end;
  }
  return allowed;
}

type Rendered = { text: string; marks: Mark[] };
function render(inlines: Inline[], out: Rendered, depth = 0): boolean {
  if (depth > 64) {
    return false;
  }
  for (const inline of inlines) {
    switch (inline.type) {
      case "text":
        if (inline.kind) {
          return false;
        }
        out.text += inline.text;
        break;
      case "line-break":
        out.text += "\n";
        break;
      case "gap":
      case "page-anchor":
        return false;
      case "bold":
      case "italic":
      case "underline":
      case "subscript":
      case "superscript":
      case "citation":
      case "link": {
        const start = out.text.length;
        if (!render(inline.children, out, depth + 1)) {
          return false;
        }
        const end = out.text.length;
        if (inline.type === "superscript") {
          out.marks.push({ kind: "call", target: "", start, end });
        }
        if (inline.type === "link" || inline.type === "citation") {
          if (inline.type === "citation" && inline.target !== undefined) {
            return false;
          }
          if (inline.href !== undefined) {
            out.marks.push({ kind: "link", target: inline.href, start, end });
          }
        }
        break;
      }
      default:
        inline satisfies never;
        return panic("Unknown inline in reread gate");
    }
  }
  return true;
}

// Ranges use the ordinal of each non-white character. A single forward pass
// translates all endpoints, even for nested calls and repeated link labels.
function ranges({ text, marks }: Rendered) {
  const offsets = new Map<number, number>();
  for (const mark of marks) {
    offsets.set(mark.start, 0);
    offsets.set(mark.end, 0);
  }
  let ordinal = 0;
  if (offsets.size) {
    for (let i = 0; i <= text.length; i++) {
      if (offsets.has(i)) {
        offsets.set(i, ordinal);
      }
      if (!gap.test(text.charAt(i))) {
        ordinal++;
      }
    }
  }
  return marks.map(({ kind, target, start, end }) => ({
    kind,
    target,
    start: offsets.get(start),
    end: offsets.get(end),
  }));
}

function compareText(
  line: OriginalLine,
  actual: string,
  changes: Set<Change>,
): Refusal | null {
  const { text, edges } = line;
  let allowed: Set<number> | undefined;
  let i = 0;
  let j = 0;
  while (true) {
    const before = i;
    const other = j;
    let breaks = 0;
    while (gap.test(text.charAt(i))) {
      if (text[i] === "\n") {
        breaks++;
      }
      i++;
    }
    while (gap.test(actual.charAt(j))) {
      if (actual[j] === "\n") {
        breaks--;
      }
      j++;
    }
    if (text[i] !== actual[j]) {
      return "original_text_mismatch";
    }
    if (breaks !== 0) {
      return "paragraph_flattened";
    }
    if (i === text.length) {
      return null;
    }
    if (before !== 0 && (before === i) !== (other === j)) {
      if (i === before || j !== other) {
        return "original_word_boundary_mismatch";
      }
      if (
        punctuation.test(text.charAt(i)) &&
        !edges.has(before) &&
        !edges.has(i) &&
        text.slice(before, i).trim() === "" &&
        !text.slice(before, i).includes("\u200b")
      ) {
        for (let k = before + 1; k < i; k++) {
          if (edges.has(k)) {
            return "original_word_boundary_mismatch";
          }
        }
        changes.add("space_before_punctuation_removed");
      } else {
        allowed ??= letterGaps(line);
        if (!allowed.has(before)) {
          return "original_word_boundary_mismatch";
        }
        changes.add("letter_spacing_normalized");
      }
    }
    i++;
    j++;
  }
}

type TextCheck = {
  line: OriginalLine;
  current: { plainText: string; inlines: Inline[] };
  prior: { plainText: string; inlines: Inline[] } | undefined;
  changes: Set<Change>;
  number?: number | undefined;
};
function checkLine({
  line,
  current,
  prior,
  changes,
  number,
}: TextCheck): Refusal | null {
  let prefix = "";
  if (number !== undefined) {
    const marker = /^\s*(?:\[(\d+)\]|\((\d+)\)|(\d+)[.)])[ \t\u00a0]+/u.exec(
      line.text,
    );
    if (
      !marker ||
      (marker[1] ?? marker[2] ?? marker[3]) !== String(number) ||
      !current.plainText.trim()
    ) {
      return "paragraph_number_mismatch";
    }
    prefix = marker[0];
    changes.add("paragraph_marker_separated");
  }
  const rendered: Rendered = { text: prefix, marks: [] };
  if (!render(current.inlines, rendered)) {
    return "inline_mismatch";
  }
  const mismatch =
    compareText(line, rendered.text, changes) ??
    compareText(line, prefix + current.plainText, changes);
  if (mismatch) {
    return mismatch;
  }
  const positions = ranges(rendered);
  if (!Bun.deepEquals(positions, ranges(line))) {
    return "inline_mismatch";
  }
  if (prior) {
    const stored: Rendered = {
      text: "number" in prior && prior.number !== undefined ? prefix : "",
      marks: [],
    };
    if (!render(prior.inlines, stored)) {
      return "inline_mismatch";
    }
    if (
      stored.marks.length &&
      (!Bun.deepEquals(ranges(stored), positions) ||
        compareText(line, stored.text, changes))
    ) {
      return "inline_mismatch";
    }
  }
  return null;
}

type OriginalPage = NonNullable<
  ReturnType<typeof extractRereadOriginal>
>[number];
type PageCheck = {
  page: OriginalPage;
  before: readonly Block[];
  after: readonly Block[];
  changes: Set<Change>;
};
type BlockCheck = {
  current: Exclude<Block, { type: "image" }>;
  prior: Exclude<Block, { type: "image" }>;
  changes: Set<Change>;
};
type OriginalBlock = OriginalPage["blocks"][number];
function checkTable(
  { current, prior, changes }: BlockCheck,
  original: Extract<OriginalBlock, { kind: "table" }>,
): Refusal | null {
  if (
    current.type !== "table" ||
    current.role !== (original.publisher ? "related-proceedings" : undefined) ||
    current.note ||
    current.rows.length !== original.rows.length
  ) {
    return "table_mismatch";
  }
  if (original.publisher) {
    changes.add("publisher_note_table");
  }
  if (
    prior.type === "table" &&
    (prior.note || prior.rows.length !== current.rows.length)
  ) {
    return "table_mismatch";
  }
  if (
    prior.type !== "table" &&
    (prior.type === "heading" ||
      prior.note ||
      prior.number !== undefined ||
      prior.inlines.some((i) => i.type !== "text"))
  ) {
    return "block_kind_lost";
  }
  return compareRows({
    current,
    prior: prior.type === "table" ? prior : undefined,
    changes,
    original,
  });
}
type RowCheck = {
  current: Extract<Block, { type: "table" }>;
  prior: Extract<Block, { type: "table" }> | undefined;
  changes: Set<Change>;
  original: Extract<OriginalBlock, { kind: "table" }>;
};
function compareRows({
  current,
  prior,
  changes,
  original,
}: RowCheck): Refusal | null {
  for (const [r, row] of original.rows.entries()) {
    const cells = current.rows[r];
    const oldCells = prior?.rows[r];
    if (
      !cells ||
      cells.length !== row.length ||
      (prior && oldCells?.length !== row.length)
    ) {
      return "table_mismatch";
    }
    for (const [c, source] of row.entries()) {
      const cell = cells[c];
      if (
        !cell ||
        source.header !== (cell.header ?? false) ||
        source.colSpan !== String(cell.colSpan ?? 1) ||
        source.rowSpan !== String(cell.rowSpan ?? 1)
      ) {
        return "table_mismatch";
      }
      const mismatch = checkLine({
        line: source.line,
        current: cell,
        prior: oldCells?.[c],
        changes,
      });
      if (mismatch) {
        return mismatch;
      }
    }
  }
  if (
    current.plainText !==
    current.rows
      .map((row) => row.map((cell) => cell.plainText).join("\t"))
      .join("\n")
  ) {
    return "table_mismatch";
  }
  return null;
}
function checkParagraph(
  { current, prior, changes }: BlockCheck,
  original: Extract<OriginalBlock, { kind: "text" }>,
): Refusal | null {
  if (current.type === "table" || prior.type === "table") {
    return "block_kind_lost";
  }
  if (
    prior.type === "heading" &&
    (current.type !== "heading" || prior.level !== current.level)
  ) {
    return "heading_lost";
  }
  if (
    current.type === "heading" &&
    prior.type !== "heading" &&
    !original.heading
  ) {
    return "block_kind_lost";
  }
  if (original.heading && current.type !== "heading") {
    return "heading_lost";
  }
  const oldNote = prior.type === "paragraph" ? prior.note : undefined;
  const note = current.type === "paragraph" ? current.note : undefined;
  if (
    (oldNote && !Bun.deepEquals(oldNote, note)) ||
    (original.note !== undefined && !note) ||
    (note &&
      !oldNote &&
      (original.note === undefined ||
        note.noteId !== original.note ||
        !original.line.text.trimStart().startsWith(note.label)))
  ) {
    return "footnote_mismatch";
  }
  const number = current.type === "paragraph" ? current.number : undefined;
  if (
    prior.type === "paragraph" &&
    prior.number !== undefined &&
    prior.number !== number
  ) {
    return "paragraph_number_mismatch";
  }
  if (current.role !== prior.role && current.type === prior.type) {
    return "block_kind_lost";
  }
  return checkLine({ line: original.line, current, prior, changes, number });
}
function checkPage({
  page,
  before,
  after,
  changes,
}: PageCheck): Refusal | null {
  if (page.blocks.length !== after.length || before.length !== after.length) {
    return "paragraph_flattened";
  }
  for (const [index, original] of page.blocks.entries()) {
    const current = after[index];
    const prior = before[index];
    if (
      !current ||
      !prior ||
      current.type === "image" ||
      prior.type === "image"
    ) {
      return "block_kind_lost";
    }
    const check = { current, prior, changes };
    const mismatch =
      original.kind === "table"
        ? checkTable(check, original)
        : checkParagraph(check, original);
    if (mismatch) {
      return mismatch;
    }
  }
  return null;
}

function sameIdentity(
  oldRow: RereadGateOldRow,
  {
    blocks: _blocks,
    metadata: _metadata,
    contentHash: _hash,
    ...identity
  }: RereadGateNewDoc,
) {
  const {
    id: _id,
    sourceRawS3Key: _raw,
    textS3Key: _text,
    normalizedS3Key: _sections,
    astS3Key: _ast,
    redactedAt: _redacted,
    withdrawnAt: _withdrawn,
    retiredAt: _retired,
    blocks: _oldBlocks,
    metadata: _oldMetadata,
    contentHash: _oldHash,
    ...stored
  } = oldRow;
  return Bun.deepEquals(stored, identity);
}
export function evaluateRereadGate({
  source,
  rawKey,
  rawBytes,
  oldRow,
  newDoc,
}: EvaluateRereadGateInput): RereadGateDecision {
  const preconditions = {
    source,
    rawKey,
    oldRow,
    newDoc,
    rawHash: sha256Hex(rawBytes),
  };
  const furniture: Furniture[] = [];
  const refuse = (reason: Refusal): RereadGateDecision => ({
    type: "refuse",
    reason,
    preconditions,
    furniture,
  });
  if (source !== "cz-ns") {
    return refuse("unsupported_original_format");
  }
  if (oldRow.redactedAt || oldRow.withdrawnAt || oldRow.retiredAt) {
    return refuse("decision_not_live");
  }
  if (
    !rawKey ||
    oldRow.sourceRawS3Key !== rawKey ||
    !oldRow.textS3Key ||
    !oldRow.normalizedS3Key ||
    !oldRow.astS3Key
  ) {
    return refuse("missing_old_corpus_keys");
  }
  if (!sameIdentity(oldRow, newDoc)) {
    return refuse("identity_changed");
  }
  if (!preservesMetadata(oldRow.metadata, newDoc.metadata)) {
    return refuse("metadata_key_lost");
  }
  const pages = extractRereadOriginal(rawBytes);
  if (!pages) {
    return refuse("unknown_page_furniture");
  }
  const changes = new Set<Change>();
  for (const [part, page] of pages.entries()) {
    for (const entry of page.furniture) {
      furniture.push({
        place: `${part}/${entry.place}`,
        characters: entry.characters,
      });
    }
    const mismatch = checkPage({
      page,
      before: oldRow.blocks,
      after: newDoc.blocks,
      changes,
    });
    if (mismatch) {
      return refuse(mismatch);
    }
  }
  if (
    Bun.deepEquals(oldRow.blocks, newDoc.blocks) &&
    Bun.deepEquals(oldRow.metadata, newDoc.metadata)
  ) {
    return { type: "unchanged", preconditions, furniture };
  }
  changes.add("original_aligned");
  return {
    type: "allow",
    preconditions,
    furniture,
    diffClasses: [...changes],
  };
}
