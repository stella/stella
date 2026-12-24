import { panic } from "better-result";

import type { ReaderDocumentTargetType } from "@stll/api-contract/legal-reader-annotations";
import type { CitedParagraphs } from "@stll/citations/national-decision";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import type { Block } from "@stll/legal-ast/document-ast";

import { activeLegalFromReaderTarget } from "@/components/ai-suggestions/active-legal-document";
import {
  decisionPassageChip,
  decisionPassageContent,
  decisionPassageMention,
  writeDecisionPassage,
} from "@/components/chat-decision-passage";
import { useOptionalChatEditorManager } from "@/components/chat-editor-provider";
import { useDocumentPassageChat } from "@/components/document-passage-chat";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import { decisionChatKey } from "@/features/chat/legal-document-chat-key";
import { ensureLegalDocumentChatThread } from "@/features/chat/legal-document-chat-threads";
import {
  createChatDraftState,
  useChatDraftStore,
} from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

/**
 * The document a reader is marking, in the terms a citation and a chat
 * reference need. Everything else about the highlighter is the same on both
 * corpora, so this union is the whole of what differs.
 */
export type ReaderAnnotationTarget =
  | {
      type: "decision";
      caseNumber: string;
      caseNumberType: DecisionPrimaryReferenceType;
      country: string;
      court: string;
      decisionDate: string | null;
      decisionType: string | null;
      ecli: string | null;
      id: string;
      /** Citable case name ("Brown v. Board of Education"); null when the
       * document does not state one. */
      name: string | null;
      /** The number the court printed on each numbered paragraph, so a
       * quotation is pinpointed the way the court's own text is cited. */
      paragraphNumberByAnchorId: ReadonlyMap<string, number>;
    }
  | {
      type: "statute";
      /** The consolidation on screen: its id already names the version, so
       * an anchor can only ever mean the wording it was placed on. */
      id: string;
      country: string;
      /** The publisher's kind of act, in its own language. */
      documentType: string | null;
      eli: string;
      /** The title as the publisher prints it, which a citation declines;
       * `title` is how the reader names the act. */
      officialTitle: string;
      /** The provision each block sits under, so a citation carries a
       * locator rather than pointing at the whole act. */
      provisionByAnchorId: ReadonlyMap<string, string>;
      title: string;
      versionValidFrom: string | null;
    };

/** How the annotation store and the API address the document. */
export const readerAnnotationTargetKey = (
  target: ReaderAnnotationTarget,
): { targetId: string; targetType: ReaderDocumentTargetType } => ({
  targetId: target.id,
  targetType: target.type,
});

/** The court's printed paragraph numbers, by the block they head. */
export const courtParagraphNumbersByAnchor = (
  blocks: readonly Block[],
): ReadonlyMap<string, number> =>
  new Map(
    blocks.flatMap((block) =>
      block.type === "paragraph" && block.number !== undefined
        ? [[block.anchorId, block.number] as const]
        : [],
    ),
  );

/**
 * The court's numbers on the first and last numbered paragraph a decision
 * passage covers, the pinpoint Czech and Slovak practice cites ("bod 115",
 * "body 115–116"): a heading or other unnumbered block the passage also
 * covers adds nothing. Null for a statute, or where the court numbered none
 * of the paragraphs.
 */
export const readerSpansParagraphs = ({
  spans,
  target,
}: {
  spans: readonly { blockAnchorId: string }[];
  target: ReaderAnnotationTarget;
}): CitedParagraphs | null => {
  if (target.type !== "decision") {
    return null;
  }
  const numbers = spans.flatMap(({ blockAnchorId }) => {
    const number = target.paragraphNumberByAnchorId.get(blockAnchorId);
    return number === undefined ? [] : [number];
  });
  const [first] = numbers;
  const last = numbers.at(-1);
  return first === undefined || last === undefined ? null : { first, last };
};

/**
 * What a citation points at inside the document, from the marked paragraphs
 * alone: the provision a statute passage sits in. A decision's locator is its
 * reporter page, which only the live selection can say, so a passage read back
 * from stored spans carries none.
 */
export const readerSpansLocator = ({
  spans,
  target,
}: {
  spans: readonly { blockAnchorId: string }[];
  target: ReaderAnnotationTarget;
}): string | null => {
  switch (target.type) {
    case "decision": {
      return null;
    }
    case "statute": {
      const blockAnchorId = spans.at(0)?.blockAnchorId;
      return blockAnchorId === undefined
        ? null
        : (target.provisionByAnchorId.get(blockAnchorId) ?? null);
    }
    default: {
      target satisfies never;
      return panic(`Unhandled reader target: ${String(target)}`);
    }
  }
};

/**
 * What a citation points at inside the document: the reporter page a
 * quotation starts on for a decision, the provision it sits in for a statute.
 * Null where the document offers neither.
 */
export const readerSelectionLocator = ({
  range,
  root,
  spans,
  target,
}: {
  range: Range;
  root: HTMLElement;
  spans: readonly SelectionAnchor[];
  target: ReaderAnnotationTarget;
}): string | null => {
  if (target.type !== "decision") {
    return readerSpansLocator({ spans, target });
  }
  let last: string | null = null;
  for (const marker of root.querySelectorAll(".reader-page-marker")) {
    // -1: the marker sits before the selection's start.
    if (range.comparePoint(marker, 0) !== -1) {
      continue;
    }
    const digits = /\d+/u.exec(marker.textContent)?.[0];
    if (digits !== undefined) {
      last = digits;
    }
  }
  return last;
};

/**
 * Opens the decision's inspector chat on the selected passage. A decision is a
 * resource the corpus tools can be handed, so the passage lands as chips with
 * the decision attached.
 */
export const askAboutDecisionPassage = ({
  quote,
  target,
}: {
  quote: string;
  target: Extract<ReaderAnnotationTarget, { type: "decision" }>;
}): void => {
  // The decision has one conversation, so the passage joins it instead of
  // opening a rival thread beside it. The draft this writes replaces
  // whatever was unsent in that composer: losing a half-typed line is the
  // lesser harm against asking the question away from the history it
  // belongs to.
  const documentKey = decisionChatKey(target.id);
  const threadId = ensureLegalDocumentChatThread({ documentKey });
  useChatDraftStore.getState().setDraft(
    getChatThreadKey({ scope: "global", threadId }),
    createChatDraftState({
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: decisionPassageContent({
              caseNumber: target.caseNumber,
              court: target.court,
              decisionId: target.id,
              quote,
            }),
          },
        ],
      },
    }),
  );
  useInspectorTabsStore.getState().openChat({
    activeLegalKey: documentKey,
    id: threadId,
    label: target.caseNumber,
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
};

type ReaderPassageQuestion = {
  /** The question as prose, naming the passage by its full citation. */
  prompt: string;
  quote: string;
  /** The passage's provision or page, which names the chip. */
  locator: string | null;
  target: ReaderAnnotationTarget;
};

/**
 * A selected passage put to the document's conversation, beside the text the
 * reader is reading. To ask, it lands as a pasted-text chip in the composer. A
 * decision brings its mention too, the reference the corpus tools read it by;
 * a consolidation has none, so its chip carries the full citation for the
 * model while showing only the provision. To explain, the prompt is sent.
 */
export const useReaderPassageChat = () => {
  const manager = useOptionalChatEditorManager();
  const chat = useDocumentPassageChat();

  return {
    ask: ({ locator, prompt, quote, target }: ReaderPassageQuestion): void => {
      switch (target.type) {
        case "decision": {
          const threadRef: ChatThreadRef = {
            scope: "global",
            threadId: ensureLegalDocumentChatThread({
              documentKey: decisionChatKey(target.id),
            }),
          };
          if (manager === null || !manager.hasLiveComposer(threadRef)) {
            askAboutDecisionPassage({ quote, target });
            return;
          }
          const passage = {
            caseNumber: target.caseNumber,
            court: target.court,
            decisionId: target.id,
            quote,
          };
          manager.insertPastedTextIntoThread(
            threadRef,
            decisionPassageChip(passage),
          );
          manager.insertMentionIntoThread(
            threadRef,
            decisionPassageMention(passage),
          );
          manager.focusThread(threadRef);
          return;
        }
        case "statute": {
          chat.ask({
            chipLabel: locator ?? target.title,
            document: activeLegalFromReaderTarget(target),
            label: target.title,
            prompt,
          });
          return;
        }
        default: {
          target satisfies never;
          panic(`Unhandled reader target: ${String(target)}`);
        }
      }
    },
    explain: ({
      prompt,
      target,
    }: Pick<ReaderPassageQuestion, "prompt" | "target">): void => {
      chat.send({
        document: activeLegalFromReaderTarget(target),
        label: target.type === "decision" ? target.caseNumber : target.title,
        prompt,
      });
    },
  };
};

/**
 * What dragging selected words carries. A decision passage drops on the chat
 * composer as chips; a statute has no reference chip, so it carries its words.
 */
export const writeReaderPassage = ({
  dataTransfer,
  quote,
  target,
}: {
  dataTransfer: DataTransfer;
  quote: string;
  target: ReaderAnnotationTarget;
}): void => {
  switch (target.type) {
    case "decision": {
      writeDecisionPassage(dataTransfer, {
        caseNumber: target.caseNumber,
        court: target.court,
        decisionId: target.id,
        quote,
      });
      return;
    }
    case "statute": {
      dataTransfer.setData("text/plain", quote);
      dataTransfer.effectAllowed = "copy";
      return;
    }
    default: {
      target satisfies never;
      return panic(`Unhandled reader target: ${String(target)}`);
    }
  }
};
