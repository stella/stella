import type { EditorState } from "@tiptap/pm/state";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION } from "@stll/folio-core";
import type { FolioDocumentOperation } from "@stll/folio-core";
import {
  createFolioAITextRangeHandle,
  resolveFolioAITextRange,
} from "@stll/folio-core/ai-edits";
import { scanDirectives } from "@stll/folio-react";
import type { DocxEditorRef } from "@stll/folio-react";

import {
  resolveStudioSuggestions,
  type StudioSuggestion,
} from "./template-studio-suggestions";

// The decoration plugin is optional (including when the eye is off). Cache
// by immutable document so caret motion never rescans an unchanged document.
const scans = new WeakMap<
  EditorState["doc"],
  ReturnType<typeof scanDirectives>
>();
export const studioDirectives = ({ doc }: EditorState) => {
  const cached = scans.get(doc);
  if (cached) {
    return cached;
  }
  const ranges = scanDirectives(doc);
  scans.set(doc, ranges);
  return ranges;
};

type Span = { from: number; to: number };

/**
 * The nearest caret after `marker`, else before it, that touches no marker: a
 * caret at a marker's edge opens that marker's settings. Null where the text
 * holds nothing but markers.
 */
export const caretOutsideMarkers = (state: EditorState, marker: Span) => {
  const markers = studioDirectives(state);
  const { doc } = state;
  const search = (start: number, direction: -1 | 1) => {
    let pos = start;
    while (pos >= 0 && pos <= doc.content.size) {
      const caret = Selection.findFrom(doc.resolve(pos), direction, true);
      if (caret === null) {
        return null;
      }
      const touched = markers.find(
        ({ from, to }) => caret.from >= from && caret.from <= to,
      );
      if (touched === undefined) {
        return caret;
      }
      pos = direction === 1 ? touched.to + 1 : touched.from - 1;
    }
    return null;
  };
  return search(marker.to + 1, 1) ?? search(marker.from - 1, -1);
};

type StudioEdit =
  | { type: "text"; range: Span; text: string }
  | { type: "insertBeforeBlock" | "insertAfterBlock"; at: number; text: string }
  | { type: "deleteBlock"; at: number };

export type StudioChange = {
  edits: StudioEdit[];
  selection?: Span;
};

type ApplyStudioChangeOptions = StudioChange & {
  editor: Pick<
    DocxEditorRef,
    "createAIEditSnapshot" | "applyDocumentOperations"
  >;
  view: EditorView;
};

// A marker can follow a note, a tab or a deleted run. Try the common
// one-to-one offset first, then identify the occurrence by its live bounds.
type ResolveStudioRangeOptions = Span & {
  doc: EditorState["doc"];
  snapshot: NonNullable<ReturnType<DocxEditorRef["createAIEditSnapshot"]>>;
  blockId: string;
  text: string;
  start: number;
};

const resolveStudioRange = ({
  doc,
  snapshot,
  from,
  to,
  start,
  blockId,
  text,
}: ResolveStudioRangeOptions) => {
  const match = (startOffset: number, endOffset: number) => {
    const range = createFolioAITextRangeHandle({
      blockId,
      text,
      startOffset,
      endOffset,
    });
    if (!range) {
      return null;
    }
    const resolved = resolveFolioAITextRange({ range, doc, snapshot });
    return resolved?.from === from && resolved.to === to ? range : null;
  };
  const direct = match(from - start, to - start);
  if (direct) {
    return direct;
  }
  const needle = doc.textBetween(from, to);
  if (!needle) {
    return null;
  }
  for (
    let offset = text.indexOf(needle);
    offset >= 0;
    offset = text.indexOf(needle, offset + 1)
  ) {
    const candidate = match(offset, offset + needle.length);
    if (candidate) {
      return candidate;
    }
  }
  return null;
};

// A range operation addresses one paragraph. Preserve any unselected
// suffix in its own paragraph, and never cross cells or embedded blocks.
const expandStudioEdits = (doc: EditorState["doc"], edits: StudioEdit[]) => {
  const expanded: StudioEdit[] = [];
  for (const edit of edits) {
    if (edit.type !== "text") {
      expanded.push(edit);
      continue;
    }
    const { from, to } = edit.range;
    if (from < 0 || from > to || to > doc.content.size) {
      return null;
    }
    const first = doc.resolve(from);
    const last = doc.resolve(to);
    if (first.sameParent(last)) {
      expanded.push(edit);
      continue;
    }
    if (
      !first.parent.isTextblock ||
      !last.parent.isTextblock ||
      first.depth !== last.depth ||
      first.sharedDepth(to) !== first.depth - 1
    ) {
      return null;
    }
    expanded.push({
      type: "text",
      range: { from, to: first.end() },
      text: edit.text,
    });
    for (let pos = first.after(); pos < last.before();) {
      const node = doc.nodeAt(pos);
      if (!node?.isTextblock) {
        return null;
      }
      expanded.push({ type: "deleteBlock", at: pos + 1 });
      pos += node.nodeSize;
    }
    if (to === last.end()) {
      expanded.push({ type: "deleteBlock", at: to });
    } else if (to !== last.start()) {
      expanded.push({
        type: "text",
        range: { from: last.start(), to },
        text: "",
      });
    }
  }
  return expanded;
};

// Positions in a gesture all refer to the same document. Resolve them before
// submitting one atomic batch, including both ends of a block or every rename.
export const applyStudioChange = ({
  editor,
  view,
  edits,
  selection,
}: ApplyStudioChangeOptions) => {
  const { doc } = view.state;
  const snapshot = editor.createAIEditSnapshot();
  if (!snapshot || edits.length === 0) {
    return false;
  }
  const expanded = expandStudioEdits(doc, edits);
  if (!expanded) {
    return false;
  }
  const anchors = new Map(
    Object.values(snapshot.anchors).map((paragraph) => [
      paragraph.from,
      paragraph,
    ]),
  );
  const operations: FolioDocumentOperation[] = [];
  for (const edit of expanded) {
    const pos = edit.type === "text" ? edit.range.from : edit.at;
    if (pos < 0 || pos > doc.content.size) {
      return false;
    }
    const start = doc.resolve(pos).start();
    const paragraph = anchors.get(start - 1);
    if (!paragraph) {
      return false;
    }
    const blockId = paragraph.id;
    const id = `template-${operations.length}`;
    switch (edit.type) {
      case "deleteBlock":
        operations.push({ id, type: edit.type, blockId });
        break;
      case "insertBeforeBlock":
      case "insertAfterBlock":
        operations.push({ id, type: edit.type, blockId, text: edit.text });
        break;
      case "text": {
        const { text } = paragraph;
        let { from, to } = edit.range;
        let replace = edit.text;
        // A Folio text range must contain a character. Include one adjacent
        // code point for caret insertions, keeping surrogate pairs intact.
        if (from === to) {
          if (text === "" && paragraph.to === paragraph.from + 2) {
            operations.push({
              id,
              type: "replaceBlock",
              blockId,
              text: replace,
            });
            break;
          }
          if (from === start) {
            const first = /^./su.exec(
              doc.textBetween(from, paragraph.to - 1),
            )?.[0];
            if (!first) {
              return false;
            }
            to += first.length;
            replace += first;
          } else {
            const last = /.$/su.exec(doc.textBetween(start, from))?.[0];
            if (!last) {
              return false;
            }
            from -= last.length;
            replace = last + replace;
          }
        }
        const range = resolveStudioRange({
          doc,
          snapshot,
          from,
          to,
          start,
          blockId,
          text,
        });
        if (!range) {
          return false;
        }
        operations.push({ id, type: "replaceRange", range, replace });
        break;
      }
    }
  }
  const result = editor.applyDocumentOperations({
    undefinedReferences: "refuse",
    snapshot,
    batch: {
      version: FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
      mode: "direct",
      atomic: true,
      operations,
    },
  });
  if (result.status !== "committed" || result.skipped.length > 0) {
    return false;
  }
  if (selection) {
    const { state } = view;
    const { from, to } = selection;
    if (
      from >= 0 &&
      from <= to &&
      to <= state.doc.content.size &&
      state.doc.resolve(to).parent.inlineContent &&
      state.doc.resolve(from).parent.inlineContent
    ) {
      view.dispatch(
        state.tr
          .setSelection(TextSelection.create(state.doc, from, to))
          .scrollIntoView(),
      );
    }
  }
  return true;
};

type SuggestionChange = {
  edits: StudioEdit[];
  applied: string[];
  stale: string[];
};

// Resolve Studio fields against one document so overlapping suggestions
// cannot replace the same range twice in the batch.
export const suggestionChange = (
  doc: EditorState["doc"],
  suggestions: readonly StudioSuggestion[],
): SuggestionChange => {
  const change: SuggestionChange = { edits: [], applied: [], stale: [] };
  const taken: Span[] = [];
  const resolve = resolveStudioSuggestions(doc);
  for (const suggestion of suggestions) {
    const anchor = resolve(suggestion)?.range;
    if (
      !anchor ||
      taken.some(({ from, to }) => anchor.from < to && anchor.to > from)
    ) {
      change.stale.push(suggestion.id);
      continue;
    }
    const range = { from: anchor.from, to: anchor.to };
    taken.push(range);
    change.edits.push({ type: "text", range, text: suggestion.suggestedText });
    change.applied.push(suggestion.id);
  }
  return change;
};
