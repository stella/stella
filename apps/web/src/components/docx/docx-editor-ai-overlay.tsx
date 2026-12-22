import type { ReactElement, ReactNode, RefObject } from "react";

import type { DocxEditorRef } from "@stll/folio-react";

import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { ReviewBar } from "@/components/ai-suggestions/review-bar";
import type { DocxComments } from "@/components/docx/app-docx-editor";

import {
  getDocxEditBlockReason,
  getDocxEditSafety,
} from "./docx-browser-editor.logic";
import type { DocxEditModeResult } from "./docx-browser-editor.logic";
import { DocxEditSurface } from "./docx-edit-surface";

type DocxEditorAiOverlayProps = {
  canSafelyEdit: boolean | undefined;
  canUnlock: boolean;
  /** The editor the overlay's AI tools and review stepper act on. */
  children: ReactElement;
  citationCheckCard: ReactNode;
  closing: boolean;
  onEditAttempt: () => void;
  docxComments: DocxComments;
  editorRef: RefObject<DocxEditorRef | null>;
  entityId: string;
  fieldId: string;
  fileName: string;
  isUnlocked: boolean;
  onDocxCommentsChange: (comments: DocxComments) => void;
  requestEditMode: () => Promise<DocxEditModeResult>;
  workspaceId: string;
};

/** The file-chat overlay and the AI review stepper around the editor. */
export const DocxEditorAiOverlay = ({
  canSafelyEdit,
  canUnlock,
  children,
  citationCheckCard,
  closing,
  onEditAttempt,
  docxComments,
  editorRef,
  entityId,
  fieldId,
  fileName,
  isUnlocked,
  onDocxCommentsChange,
  requestEditMode,
  workspaceId,
}: DocxEditorAiOverlayProps) => (
  <div inert={closing} className="min-w-0 flex-1 overflow-hidden">
    <FileViewerWithAI
      activeFile={{
        editable: canUnlock,
        entityId,
        fileFieldId: fieldId,
        fileName,
      }}
      docxComments={docxComments}
      docxEditable={isUnlocked}
      docxEditSafety={getDocxEditSafety({ canSafelyEdit })}
      docxEditorRef={editorRef}
      fileReviewBar={
        <ReviewBar
          applyBlockReason={getDocxEditBlockReason({ canSafelyEdit })}
          docxEditable={isUnlocked}
          docxEditorRef={editorRef}
          entityId={entityId}
          persistence={{ type: "workspace", workspaceId, fileFieldId: fieldId }}
          requestDocxEditMode={requestEditMode}
        />
      }
      onDocxCommentsChange={onDocxCommentsChange}
      requestDocxEditMode={requestEditMode}
      workspaceId={workspaceId}
    >
      <DocxEditSurface
        canUnlock={canUnlock}
        isEditing={isUnlocked}
        onEditAttempt={onEditAttempt}
      >
        {children}
      </DocxEditSurface>
      {citationCheckCard}
    </FileViewerWithAI>
  </div>
);
