import {
  isCzechOpeningFormula,
  normalizeCzechJudgeName,
} from "@stll/legal-ast/czech-document-roles";
import {
  type Block,
  type Inline,
  plainTextOf,
  type TableCell,
} from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";

import type { DecisionTextFields } from "@/api/lib/case-law/decision-text";
import {
  extractRereadOriginal,
  type Furniture,
  Stream,
} from "@/api/lib/case-law/reread-original-extract";
import { isRecord } from "@/api/lib/type-guards";

type DocumentFields = {
  readonly caseNumber: string;
  readonly caseNumberType: string;
  readonly court: string;
  readonly country: string;
  readonly language: string;
  readonly courtId: string | null;
  readonly sheetNumber: string | null;
  readonly decisionDate: string | null;
  readonly ecli: string | null;
  readonly sourceDocumentId: string | null;
  readonly decisionType: string | null;
  readonly judge: string | null;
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
  readonly textFields?: DecisionTextFields;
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
  | "stored_text_repaired"
  | "judge_signature_normalized"
  | "metadata_spacing_normalized"
  | "complaint_cell_structured"
  | "caption_split"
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
  | {
      readonly type: "refuse";
      readonly reason: Refusal;
      readonly position: number;
    }
);

function kept(
  old: unknown,
  next: unknown,
  changes: Set<Change>,
  key = "",
): boolean {
  if (old === next || old === null || old === undefined) {
    return true;
  }
  if (Array.isArray(old)) {
    return old.every((v, i) =>
      kept(v, Array.isArray(next) ? next[i] : undefined, changes, key),
    );
  }
  if (isRecord(old)) {
    return Object.entries(old).every(([k, v]) =>
      kept(v, isRecord(next) ? next[k] : undefined, changes, key || k),
    );
  }
  if (typeof old !== "string" || !old.trim()) {
    return typeof old === "string";
  }
  const category = key === "category" || key === "kategorieRozhodnuti";
  if (key === "judge" && normalizeCzechJudgeName(old) === next) {
    changes.add("judge_signature_normalized");
  } else if (category && old.replace(/\s+/gu, " ") === next) {
    changes.add("metadata_spacing_normalized");
  } else if (
    key === "ustavniStiznost" &&
    isRecord(next) &&
    next["sourceValue"] === old
  ) {
    changes.add("complaint_cell_structured");
  } else {
    return false;
  }
  return true;
}
function render(nodes: Inline[], out: Stream, depth = 0): boolean {
  for (const node of nodes) {
    const start = out.text.length;
    if (node.type === "text" && !node.kind) {
      out.add(node.text);
    } else if (node.type === "line-break") {
      out.breaks.add(start);
    } else if ("children" in node) {
      if (depth >= 64 || !render(node.children, out, depth + 1)) {
        return false;
      }
      if (node.type === "superscript") {
        out.mark("call", start);
      }
      if (node.type === "citation" && node.target) {
        return false;
      }
      if ("href" in node && node.href) {
        out.mark("link", start, node.href);
      }
    } else {
      return false;
    }
  }
  return true;
}
class DocumentStream extends Stream {
  titles = new Set<number>();
  formulae = new Map<number, number>();
  failure?: Refusal;
  failurePosition = 0;
  constructor(blocks: readonly Block[], source: Stream, publisher: boolean) {
    super();
    const compact = (s: string) => s.trim().replace(/\s+/gu, " ");
    const body = ({ plainText, inlines }: TableCell) => {
      const rendered = render(inlines, this) && compact(plainTextOf(inlines));
      if (rendered !== compact(plainText)) {
        this.failure = "inline_mismatch";
      }
    };
    for (const block of blocks) {
      const start = this.text.length;
      this.failurePosition = this.failure ? this.failurePosition : start;
      if (block.type === "image") {
        this.failure = "block_kind_lost";
        return;
      }
      if (block.role === "decision-title") {
        this.titles.add(start);
      }
      this.edges.add(start);
      if (block.type === "table") {
        const lines = [];
        const note = block.role === "related-proceedings";
        for (const row of block.rows) {
          const rowStart = this.text.length;
          for (const cell of row) {
            const offset = this.text.length;
            body(cell);
            this.mark("cell", offset);
            this.edges.add(offset);
          }
          this.mark("tr", rowStart);
          lines.push(row.map((c) => c.plainText).join("\t"));
        }
        this.mark("table", start);
        if (
          lines.join("\n") !== block.plainText ||
          note !== (publisher && !start)
        ) {
          this.failure = "table_mismatch";
        }
      } else {
        if (block.type === "paragraph" && block.number !== undefined) {
          const n = block.number;
          const marker = [`[${n}]`, `(${n})`, `${n}.`, `${n})`].find((m) =>
            source.text.startsWith(m, start),
          );
          if (!marker) {
            this.failure = "paragraph_number_mismatch";
          } else {
            this.add(marker);
            this.markerEnds.add(this.text.length);
          }
        }
        body(block);
        if (block.type === "heading") {
          this.headings.set(start, this.text.length);
        }
        const opening = block.role === "opening-formula";
        if (opening && isCzechOpeningFormula(block.plainText)) {
          this.formulae.set(start, this.text.length);
        }
        if (block.type === "paragraph" && block.note) {
          this.mark("note", start, block.note.noteId);
          if (!block.plainText.startsWith(block.note.label)) {
            this.failure = "footnote_mismatch";
          }
        }
      }
      if (start === this.text.length) {
        this.failure ??= "block_kind_lost";
      }
    }
  }
}
function compare(
  page: Stream,
  prior: DocumentStream,
  doc: DocumentStream,
  changes: Set<Change>,
) {
  const fail = (reason: Refusal, position: number) => ({ reason, position });
  if (doc.failure) {
    return fail(doc.failure, doc.failurePosition);
  }
  const { text } = page;
  function common(other: string) {
    let i = 0;
    while (i < text.length && text[i] === other[i]) {
      i++;
    }
    return i;
  }
  if (text !== doc.text) {
    return fail("original_text_mismatch", common(doc.text));
  }
  const edges = page.edges.union(page.breaks);
  const boundaries = doc.edges.union(doc.breaks);
  for (const i of boundaries) {
    if (i && !edges.has(i)) {
      return fail("paragraph_flattened", i);
    }
  }
  function spacing() {
    const visible = (i: number) =>
      i > 0 && i < text.length && !doc.markerEnds.has(i);
    for (const i of doc.spaces.difference(page.spaces)) {
      if (visible(i) && !edges.has(i)) {
        return fail("original_word_boundary_mismatch", i);
      }
    }
    const letter = (i: number) => /\p{L}/u.test(text.charAt(i));
    const gap = (i: number) => page.spaces.has(i) || edges.has(i);
    const isolated = (i: number) =>
      letter(i) && (gap(i) || !letter(i - 1)) && (gap(i + 1) || !letter(i + 1));
    for (const i of page.spaces.difference(doc.spaces)) {
      if (!visible(i) || boundaries.has(i)) {
        continue;
      }
      if (/[^\p{N}][.,;:!?]/u.test(text.slice(i - 1, i + 1))) {
        changes.add("space_before_punctuation_removed");
      } else if (page.letterGaps.has(i) && isolated(i - 1) && isolated(i)) {
        changes.add("letter_spacing_normalized");
      } else {
        return fail("original_word_boundary_mismatch", i);
      }
    }
    if (doc.markerEnds.size) {
      changes.add("paragraph_marker_separated");
    }
    return null;
  }
  return spacing() ?? structure();
  function structure() {
    for (const [i, end] of page.headings) {
      if (doc.headings.get(i) !== end) {
        return fail("heading_lost", i);
      }
    }
    const delta = text.length - prior.text.length;
    let suffix = prior.text.length;
    const prefix = prior.text === text ? text.length + 1 : common(prior.text);
    if (prior.text !== text) {
      changes.add("stored_text_repaired");

      while (
        suffix > prefix &&
        prior.text[suffix - 1] === text[suffix + delta - 1]
      ) {
        suffix--;
      }
    }
    function align(i: number) {
      if (i < prefix) {
        return i;
      }
      return i > suffix ? i + delta : undefined;
    }
    const links = new Set(doc.marks.map((m) => JSON.stringify(m)));
    for (const [kind, a, b, target] of prior.marks) {
      links.add(JSON.stringify([kind, align(a), align(b), target]));
    }
    const required = page.marks.filter(
      (m) => m[0] !== "link" || links.has(JSON.stringify(m)),
    );
    for (const [index, m] of required.entries()) {
      if (!Bun.deepEquals(m, doc.marks[index])) {
        return fail("inline_mismatch", m[1]);
      }
    }
    const extra = doc.marks.at(required.length);
    if (extra) {
      return fail("inline_mismatch", extra[1]);
    }
    for (const old of [...prior.edges, ...prior.breaks]) {
      const i = align(old);
      if (i === undefined || !i || !edges.has(i) || doc.edges.has(i)) {
        continue;
      }
      if (prior.edges.has(old) || !doc.breaks.has(i)) {
        return fail("paragraph_flattened", i);
      }
    }
    return headings();
    function headings() {
      for (const [old, last] of prior.headings) {
        const i = old === prefix && prefix > 0 ? old : align(old);
        const end = last === suffix ? last + delta : align(last);
        if (i === undefined || end === undefined) {
          continue;
        }
        let cursor = i;
        let split = false;
        let title = false;
        while (cursor < end) {
          const next = doc.headings.get(cursor) ?? doc.formulae.get(cursor);
          if (next === undefined || next > end) {
            return fail("heading_lost", cursor);
          }
          split ||= doc.formulae.has(cursor);
          title ||= doc.titles.has(cursor);
          cursor = next;
        }
        if (split) {
          if (!title && !doc.titles.has(end)) {
            return fail("heading_lost", i);
          }
          changes.add("caption_split");
        }
      }
      return null;
    }
  }
}
export function evaluateRereadGate({
  rawBytes,
  ...input
}: EvaluateRereadGateInput): RereadGateDecision {
  const { source, oldRow, newDoc, rawKey } = input;
  const preconditions = { ...input, rawHash: sha256Hex(rawBytes) };
  const furniture: Furniture[] = [];
  const evidence = { preconditions, furniture };
  const refuse = (reason: Refusal, position = 0): RereadGateDecision => ({
    type: "refuse",
    reason,
    position,
    ...evidence,
  });
  if (source !== "cz-ns") {
    return refuse("unsupported_original_format");
  }
  if (oldRow.redactedAt || oldRow.withdrawnAt || oldRow.retiredAt) {
    return refuse("decision_not_live");
  }
  const { textS3Key, normalizedS3Key, astS3Key } = oldRow;
  const keys = [rawKey, textS3Key, normalizedS3Key, astS3Key];
  if (oldRow.sourceRawS3Key !== rawKey || !keys.every(Boolean)) {
    return refuse("missing_old_corpus_keys");
  }

  const { metadata, blocks, contentHash: _, textFields, ...identity } = newDoc;
  const changes = new Set<Change>();
  let identical = true;
  for (const [key, value] of Object.entries(identity)) {
    const stored: unknown = Object.getOwnPropertyDescriptor(oldRow, key)?.value;
    if (stored === value) {
      continue;
    }
    const canFill = ["judge", "decisionType", "sheetNumber"].includes(key);
    if (!canFill || !kept(stored, value, changes, key)) {
      return refuse("identity_changed");
    }
    identical = false;
  }
  const fields = Object.entries(textFields ?? {}).flatMap(([k, v]) =>
    v.type === "present" ? [[k, v.text] as const] : [],
  );
  const projected = { ...Object.fromEntries(fields), ...metadata };
  if (!kept(oldRow.metadata, projected, changes)) {
    return refuse("metadata_key_lost");
  }
  const pages = extractRereadOriginal(rawBytes);
  if (!pages) {
    return refuse("unknown_page_furniture");
  }

  for (const [part, { page, publisher, furniture: items }] of pages.entries()) {
    for (const item of items) {
      furniture.push(item);
    }
    if (publisher) {
      changes.add("publisher_note_table");
    }
    // The print note is part of the AST. The detail template has its own independent note.
    const skip = part > 0 && pages.at(0)?.publisher === true;
    const read = (list: readonly Block[]) =>
      new DocumentStream(skip ? list.slice(1) : list, page, !part && publisher);
    const mismatch = compare(page, read(oldRow.blocks), read(blocks), changes);
    if (mismatch) {
      return refuse(mismatch.reason, mismatch.position);
    }
  }
  const prior = [oldRow.blocks, oldRow.metadata];
  if (identical && Bun.deepEquals(prior, [blocks, metadata])) {
    return { type: "unchanged", ...evidence };
  }
  changes.add("original_aligned");
  return { type: "allow", ...evidence, diffClasses: [...changes] };
}
