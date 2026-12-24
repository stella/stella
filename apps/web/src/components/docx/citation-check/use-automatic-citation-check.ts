/**
 * Checking the citations the writer types, without being asked.
 *
 * The signal is the editor's own selection callback, which fires on every
 * selection-bearing transaction: typing, clicking, arrow keys. Nothing polls
 * and nothing reads the document per keystroke — the callback only records
 * where the caret is and restarts a timer. When the writing there stops, the
 * paragraph under the caret is read once and, if it names a decision, the
 * sentence around it is checked.
 */

import { useRef } from "react";
import type { RefObject } from "react";

import {
  useDebouncedCallback,
  useExternalSyncEffect,
  useLatestCallback,
} from "@stll/ui/effects";

import type { DocxEditorRef } from "@/components/docx/app-docx-editor";
import { detached } from "@/lib/detached";

/**
 * How long the paragraph has to stand still before it is checked. Long enough
 * that a sentence being typed is not sent word by word, short enough that the
 * answer arrives while the writer is still on the citation.
 */
export const SETTLE_MS = 1500;

type DocumentBlock = { id: string; text: string };

/**
 * The paragraphs a document range touches, in order. None when the editor has
 * no live view or the range falls between anchors, which costs the check a run
 * and nothing else.
 */
export const blocksTouching = (
  editor: DocxEditorRef | null,
  range: { from: number; to: number },
): DocumentBlock[] => {
  const snapshot = editor?.createAIEditSnapshot() ?? null;
  if (snapshot === null) {
    return [];
  }
  return Object.values(snapshot.anchors)
    .filter(({ from, to }) => from <= range.to && range.from <= to)
    .toSorted((left, right) => left.from - right.from)
    .map(({ id, text }) => ({ id, text }));
};

type AutomaticCitationCheckOptions = {
  /** Whether the writer is known to want paragraphs checked unasked. */
  enabled: boolean;
  editorRef: RefObject<DocxEditorRef | null>;
  checkParagraph: (request: {
    paragraphText: string;
    blockId: string | null;
  }) => Promise<void>;
  /** Ends the checks already sent. */
  stopRunning: () => void;
  settleMs: number;
};

type AutomaticCitationCheck = {
  /**
   * What the editor calls on every selection change. Reading the whole
   * document to find the caret's paragraph is the one expensive step, so it
   * happens after the timer, not here.
   */
  caretMoved: (position: number) => void;
  /**
   * The writer asked for a check themselves: the pending one is dropped, and
   * these paragraphs are left alone until the caret settles in another one or
   * in one whose text changed.
   */
  yieldTo: (blocks: readonly DocumentBlock[]) => void;
  /** Yields to a check asked for from the card, wherever the caret is. */
  yieldCaretBlock: () => void;
  /** The writer dismissed what they asked for. */
  resume: () => void;
};

export const useAutomaticCitationCheck = ({
  checkParagraph,
  editorRef,
  enabled,
  settleMs,
  stopRunning,
}: AutomaticCitationCheckOptions): AutomaticCitationCheck => {
  const caretRef = useRef<number | null>(null);
  const yieldedRef = useRef<readonly DocumentBlock[]>([]);
  const caretBlock = () => {
    const caret = caretRef.current;
    return caret === null
      ? undefined
      : blocksTouching(editorRef.current, { from: caret, to: caret }).at(0);
  };
  const checkSettledParagraph = useDebouncedCallback(() => {
    const block = caretBlock();
    // The editor also reports the selection when it lays the page out again,
    // so a report alone does not mean the writer moved.
    if (
      block === undefined ||
      yieldedRef.current.some(
        ({ id, text }) => id === block.id && text === block.text,
      )
    ) {
      return;
    }
    yieldedRef.current = [];
    detached(
      checkParagraph({ paragraphText: block.text, blockId: block.id }),
      "docx.citation-check-automatic",
    );
  }, settleMs);
  const stop = useLatestCallback(() => {
    checkSettledParagraph.cancel();
    stopRunning();
  });
  // Switching off, or closing the editor, reaches the check already under way:
  // the timer and the requests outlive the render that started them.
  useExternalSyncEffect(() => (enabled ? stop : undefined), [enabled, stop]);
  const yieldTo = (blocks: readonly DocumentBlock[]) => {
    checkSettledParagraph.cancel();
    yieldedRef.current = blocks;
  };

  return {
    caretMoved: (position) => {
      caretRef.current = position;
      if (enabled) {
        checkSettledParagraph();
      }
    },
    yieldTo,
    yieldCaretBlock: () => {
      const block = caretBlock();
      yieldTo(block === undefined ? [] : [block]);
    },
    resume: () => {
      yieldedRef.current = [];
    },
  };
};
