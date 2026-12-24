/**
 * The citation check's working half, loaded only once the feature is on: the
 * reference reader, the automatic check as the caret settles in a paragraph,
 * the context-menu entry on a selection that names a decision, and the card
 * that holds the answers. `use-docx-citation-check` keeps the editor side
 * small and imports this module lazily, so a cold visit never pays for it.
 */

import { useRef, useState } from "react";
import type { RefObject } from "react";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { FileSearchIcon } from "@stll/ui/icons";

import type { DocxEditorRef } from "@/components/docx/app-docx-editor";
import {
  blocksTouching,
  SETTLE_MS,
  useAutomaticCitationCheck,
} from "@/components/docx/citation-check/use-automatic-citation-check";
import type {
  CitationCheckMenu,
  TextSelection,
} from "@/components/docx/citation-check/use-docx-citation-check";
import { CitationCheckCard } from "@/features/case-law/citation-check/citation-check-card";
import { citationCheckCatalog } from "@/features/case-law/citation-check/citation-check-catalog";
import { decisionReferencesIn } from "@/features/case-law/citation-check/decision-reference.logic";
import { useCheckCitationsWhileWriting } from "@/features/case-law/citation-check/use-check-citations-while-writing";
import { useCitationCheck } from "@/features/case-law/citation-check/use-citation-check";
import { detached } from "@/lib/detached";

const CHECK_CITATION_CONTEXT_ID = "stella.check-citation";

type CitationCheckHostProps = {
  editorRef: RefObject<DocxEditorRef | null>;
  /** Where the editor's selection bridge finds this host's handler. */
  selectionRef: RefObject<((selection: TextSelection) => void) | null>;
  /** The context-menu entry, or null while the selection names no decision. */
  onMenuChange: (menu: CitationCheckMenu | null) => void;
  settleMs?: number | undefined;
};

const CitationCheckHostContents = ({
  editorRef,
  onMenuChange,
  selectionRef,
  settleMs = SETTLE_MS,
}: CitationCheckHostProps) => {
  const t = citationCheckCatalog.useTranslations();
  // The decision reference the current selection names, if any: what decides
  // whether the context menu offers a citation check.
  const [citedReference, setCitedReference] = useState<string | null>(null);
  // Held in a ref, not in state: right-click can collapse the live selection
  // before the context action fires, so the sentence the writer had
  // highlighted is read from here rather than from the view.
  const lastSelectionRef = useRef<TextSelection | null>(null);
  const citationCheck = useCitationCheck();
  const whileWriting = useCheckCitationsWhileWriting();
  // The check also runs unasked, on whatever paragraph the caret settles in,
  // in read-only documents too: reading a colleague's draft is when a
  // citation most wants checking, and the check only reads.
  // The writer can switch it off; asking for a check works either way.
  const automaticCheck = useAutomaticCitationCheck({
    editorRef,
    enabled: whileWriting.confirmedOn,
    checkParagraph: citationCheck.runSettledParagraph,
    settleMs,
    stopRunning: citationCheck.stopAutomatic,
  });

  const runSelectedCheck = useLatestCallback(
    (range: { from: number; to: number }) => {
      const selection = lastSelectionRef.current;
      if (citedReference === null || selection === null) {
        return;
      }
      // All of them: collapsing the selection leaves the caret at either end.
      const blocks = blocksTouching(editorRef.current, range);
      automaticCheck.yieldTo(blocks);
      detached(
        citationCheck.runSelected({
          citation: citedReference,
          // The writer's own selection is the sentence being checked; the
          // editor never widens it, so what is judged is what was highlighted.
          claim: selection.text,
          blockId: blocks.at(0)?.id ?? null,
        }),
        "docx.citation-check",
      );
    },
  );

  const handleSelection = useLatestCallback((selection: TextSelection) => {
    lastSelectionRef.current = selection;
    // Only the reference itself reaches state, so the host re-renders when
    // the "Check citation" entry appears or disappears and not on every
    // selection-bearing transaction.
    const reference = decisionReferencesIn(selection.text).at(0)?.text ?? null;
    setCitedReference((current) =>
      current === reference ? current : reference,
    );
    automaticCheck.caretMoved(selection.from);
  });

  // The editor's props live in the component that renders it, so the
  // selection handler and the menu entry are handed over to it.
  useExternalSyncEffect(() => {
    selectionRef.current = handleSelection;
    return () => {
      selectionRef.current = null;
    };
  }, [selectionRef, handleSelection]);
  useExternalSyncEffect(() => {
    onMenuChange(
      citedReference === null
        ? null
        : {
            customContextMenuItems: [
              {
                id: CHECK_CITATION_CONTEXT_ID,
                label: t("citationCheck.action"),
                requiresSelection: true,
                icon: <FileSearchIcon size={14} />,
              },
            ],
            onCustomContextAction: (id, range) => {
              if (id === CHECK_CITATION_CONTEXT_ID) {
                runSelectedCheck(range);
              }
            },
          },
    );
    return () => {
      onMenuChange(null);
    };
  }, [citedReference, onMenuChange, runSelectedCheck, t]);

  return (
    <CitationCheckCard
      onChoose={(request) => {
        automaticCheck.yieldCaretBlock();
        detached(citationCheck.runChosen(request), "docx.citation-check");
      }}
      onDismiss={() => {
        automaticCheck.resume();
        citationCheck.dismiss();
      }}
      onRetry={(result) => {
        automaticCheck.yieldCaretBlock();
        detached(citationCheck.runAgain(result), "docx.citation-check");
      }}
      onRevealParagraph={(blockId) => {
        editorRef.current?.scrollToBlock(blockId);
      }}
      state={citationCheck.state}
      whileWriting={whileWriting}
    />
  );
};

/**
 * The host with the check's strings: mounted beside the editor and showing
 * nothing until a check runs, so nothing renders while the strings load.
 */
export const CitationCheckHost = (props: CitationCheckHostProps) => (
  <citationCheckCatalog.Provider fallback={null}>
    <CitationCheckHostContents {...props} />
  </citationCheckCatalog.Provider>
);
