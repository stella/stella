import type { RefObject } from "react";

import type {
  DocxCompatibility,
  DocxEditorRef,
  EditorMode,
  FolioFieldInsertion,
} from "@stll/folio-react";

import { useEvidenceReferences } from "@/components/docx/use-evidence-references";
import { detached } from "@/lib/detached";

import { canInsertEvidenceReference } from "./docx-browser-editor.logic";
import type { DocxEditModeResult } from "./docx-browser-editor.logic";

export type EvidenceReferencesDialogState = "closed" | "open" | "requested";

type UseEvidenceReferenceInsertionOptions = {
  canUnlock: boolean;
  compatibility: DocxCompatibility | null;
  /** Whether an edit session open was already attempted. */
  didOpenRef: RefObject<boolean>;
  dialogState: EvidenceReferencesDialogState;
  editorMode: EditorMode;
  editorRef: RefObject<DocxEditorRef | null>;
  isUnlocked: boolean;
  onDialogStateChange: (state: EvidenceReferencesDialogState) => void;
  requestEditMode: () => Promise<DocxEditModeResult>;
};

/**
 * Evidence references for the toolbar button and its dialog. Opening the
 * dialog on a locked document requests edit mode first; the dialog opens once
 * the document unlocks.
 */
export const useEvidenceReferenceInsertion = ({
  canUnlock,
  compatibility,
  didOpenRef,
  dialogState,
  editorMode,
  editorRef,
  isUnlocked,
  onDialogStateChange,
  requestEditMode,
}: UseEvidenceReferenceInsertionOptions) => {
  const editable = isUnlocked && editorMode !== "viewing";
  const canInsert = canInsertEvidenceReference(canUnlock, compatibility);
  const open =
    dialogState === "open" || (dialogState === "requested" && isUnlocked);
  const evidence = useEvidenceReferences({
    dialogOpen: open,
    trackPresence: !canInsert,
  });

  const handleEvidenceReferencesClick = () => {
    if (!canInsert || isUnlocked) {
      if (canInsert) {
        editorRef.current?.ensureEditorView({ focus: false });
      }
      onDialogStateChange("open");
      return;
    }

    editorRef.current?.ensureEditorView({ focus: false });
    onDialogStateChange("requested");
    if (!didOpenRef.current) {
      detached(requestEditMode(), "evidence-reference.request-edit-mode");
    }
  };

  return {
    canInsert,
    /** `EvidenceReferencesDialog` props besides the document identity. */
    dialog: {
      canInsert,
      document: evidence.dialogDocument,
      editable,
      open,
      onOpenChange: (nextOpen: boolean) => {
        onDialogStateChange(nextOpen ? "open" : "closed");
      },
      insertField: (field: FolioFieldInsertion) =>
        editorRef.current?.insertField(field) ?? false,
    },
    derivedFields: evidence.derivedFields,
    hasReferences: evidence.hasReferences,
    onClick: handleEvidenceReferencesClick,
    plugins: evidence.plugins,
  };
};

export type EvidenceReferenceInsertion = ReturnType<
  typeof useEvidenceReferenceInsertion
>;
