import { panic } from "better-result";

import { pushEach } from "@stll/collections";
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
  | "stored_text_not_in_original"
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
  | {
      readonly type: "allow";
      readonly diffClasses: readonly Change[];
      readonly markers: ReadonlyMap<number, string>;
      readonly visibleHash: string;
    }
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
  constructor(
    blocks: readonly Block[],
    source: Stream,
    mode: "stored" | "publisher" | "body",
  ) {
    super();
    const stored = mode === "stored";
    const compact = (s: string) =>
      s.trim().replace(/\s+/gu, () => (stored ? "" : " "));
    const body = ({ plainText, inlines }: TableCell) => {
      const rendered = render(inlines, this) && compact(plainTextOf(inlines));
      if (rendered !== compact(plainText)) {
        this.failure = "inline_mismatch";
      }
    };
    let scanned = 0;
    let matched = 0;
    for (const [index, block] of blocks.entries()) {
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
          (!stored && note !== (mode === "publisher" && !start))
        ) {
          this.failure = "table_mismatch";
        }
      } else {
        if (block.type === "paragraph" && block.number !== undefined) {
          const n = block.number;
          // Stored offsets can lag the page after earlier omissions.
          while (scanned < (stored ? start : 0)) {
            matched =
              source.text.indexOf(this.text.charAt(scanned++), matched) + 1;
            if (!matched) {
              this.failure = "stored_text_not_in_original";
              return;
            }
          }
          const forms = [`[${n}]`, `(${n})`, `${n}.`, `${n})`];
          let at = stored ? matched : start;
          const matches = (m: string) =>
            source.text.startsWith(m, at) && source.gap(at + m.length);
          const limit = stored ? source.text.length : start;
          while (at < limit && !forms.some(matches)) {
            at++;
          }
          const marker = forms.find(matches);
          if (!marker) {
            this.failure = "paragraph_number_mismatch";
          } else {
            this.add(marker);
            scanned = this.text.length;
            matched = at + marker.length;
            this.markers.set(index, marker);
            this.spaces.add(this.text.length);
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
  const invalid = prior.failure ? prior : doc;
  if (invalid.failure) {
    return fail(invalid.failure, invalid.failurePosition);
  }
  const { text } = page;
  if (text !== doc.text) {
    let i = 0;
    while (i < text.length && text[i] === doc.text[i]) {
      i++;
    }
    return fail("original_text_mismatch", i);
  }
  // A cut can fall anywhere between the earliest prefix and the latest
  // suffix. Require every source witness in that interval.
  const left = new Uint32Array(prior.text.length + 1);
  const right = new Uint32Array(left.length);
  let position = 0;
  for (let i = 0; i < prior.text.length; i++) {
    position = text.indexOf(prior.text.charAt(i), position);
    if (position < 0) {
      return fail("stored_text_not_in_original", i);
    }
    left[i + 1] = ++position;
  }
  position = text.length;
  right[prior.text.length] = position;
  for (let i = prior.text.length - 1; i >= 0; i--) {
    position = text.lastIndexOf(prior.text.charAt(i), position - 1);
    right[i] = position;
  }
  const before = (i: number) => left[i] ?? panic("Invalid prefix offset");
  const after = (i: number) => right[i] ?? panic("Invalid suffix offset");
  if (prior.text !== text) {
    changes.add("stored_text_repaired");
  }
  const edges = page.edges.union(page.breaks);
  for (const i of doc.edges.union(doc.breaks)) {
    if (i && !edges.has(i)) {
      return fail("paragraph_flattened", i);
    }
  }
  const gaps = page.spaces.union(edges);
  const letter = (i: number) => /\p{L}/u.test(text.charAt(i));
  const isolated = (i: number) =>
    letter(i) &&
    (gaps.has(i) || !letter(i - 1)) &&
    (gaps.has(i + 1) || !letter(i + 1));
  const closes = (i: number) => /[.,;:!?)\]}“”‘’»›"']/u.test(text.charAt(i));
  const opens = (i: number) => /[([{„‚“‘«‹"']/u.test(text.charAt(i));
  const keptGap = (i: number) =>
    !i || i === text.length || (gaps.has(i) && doc.gap(i));
  for (const i of gaps.union(doc.spaces)) {
    if (!i || i === text.length || doc.gap(i) === gaps.has(i)) {
      continue;
    }
    const closing = closes(i) && (keptGap(i + 1) || closes(i + 1));
    const opening = opens(i - 1) && (keptGap(i - 1) || opens(i - 2));
    if (gaps.has(i) && (closing || opening)) {
      continue;
    }
    const fold = page.letterGaps.has(i) && !edges.has(i);
    if (fold && isolated(i - 1) && isolated(i)) {
      changes.add("letter_spacing_normalized");
    } else {
      return fail("original_word_boundary_mismatch", i);
    }
  }
  return structure();
  function structure() {
    for (const [i, end] of page.headings) {
      if (doc.headings.get(i) !== end) {
        return fail("heading_lost", i);
      }
    }
    // One link must cover even the widest possible placement of its text.
    const links = new Map<number, (typeof doc.marks)[number]>();
    for (const mark of doc.marks.filter(([kind]) => kind === "link")) {
      for (let i = mark[1]; i < mark[2]; i++) {
        links.set(i, mark);
      }
    }
    const anchors = prior.marks.filter(([kind]) => kind === "link");
    for (const [, a, b, target] of anchors) {
      const link = a < b ? links.get(before(a + 1) - 1) : undefined;
      const covers =
        link !== undefined && link[2] > after(b - 1) && link[1] >= before(a);
      if (!covers || link[3] !== target || link[2] > after(b)) {
        return fail("inline_mismatch", before(a));
      }
    }
    const required = page.marks.filter(
      ([kind, start]) => kind !== "link" || links.has(start),
    );
    const mismatch = required.find((m, i) => !Bun.deepEquals(m, doc.marks[i]));
    const drift = mismatch ?? doc.marks.at(required.length);
    if (drift) {
      return fail("inline_mismatch", drift[1]);
    }
    const cuts = prior.edges.union(prior.breaks);
    cuts.delete(0);
    cuts.delete(prior.text.length);
    for (const old of cuts) {
      if (after(old - 1) >= before(old + 1) - 1) {
        return fail("paragraph_flattened", before(old));
      }
      for (let i = before(old); i <= after(old); i++) {
        const keptBreak = doc.breaks.has(i) && !prior.edges.has(old);
        if (edges.has(i) && !doc.edges.has(i) && !keptBreak) {
          return fail("paragraph_flattened", i);
        }
      }
    }
    return headings();
    function headings() {
      for (const [old, last] of prior.headings) {
        let i = before(old);
        let end = after(last);
        while (i < after(old) && !edges.has(i)) {
          i++;
        }
        while (end > before(last) && !edges.has(end)) {
          end--;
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
  const furniture: Furniture[] = [];
  const preconditions = { ...input, rawHash: sha256Hex(rawBytes) };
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
  const print = pages?.at(0);
  if (!pages || !print) {
    return refuse("unknown_page_furniture");
  }
  let markers = new Map<number, string>();
  for (const [part, { page, publisher, furniture: items }] of pages.entries()) {
    pushEach(furniture, items);
    if (publisher) {
      changes.add("publisher_note_table");
    }
    // The print note is part of the AST. The detail template has its own independent note.
    const skip = part > 0 && print.publisher;
    const body = (list: readonly Block[]) => (skip ? list.slice(1) : list);
    const mode = !part && publisher ? "publisher" : "body";
    const next = new DocumentStream(body(blocks), page, mode);
    const old = new DocumentStream(body(oldRow.blocks), page, "stored");
    markers = part ? markers : next.markers;
    const mismatch = compare(page, old, next, changes);
    if (mismatch) {
      return refuse(mismatch.reason, mismatch.position);
    }
  }
  const prior = [oldRow.blocks, oldRow.metadata];
  if (identical && Bun.deepEquals(prior, [blocks, metadata])) {
    return { type: "unchanged", ...evidence };
  }
  if (markers.size) {
    changes.add("paragraph_marker_separated");
  }
  const visibleHash = sha256Hex(print.page.text);
  const diffClasses = [...changes.add("original_aligned")];
  return { type: "allow", ...evidence, markers, visibleHash, diffClasses };
}
