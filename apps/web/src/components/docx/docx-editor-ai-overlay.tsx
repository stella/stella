import type { ReactElement, ReactNode, RefObject } from "react";

import type { DocxEditorRef } from "@stll/folio-react";

import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { ReviewBar } from "@/components/ai-suggestions/review-bar";
import { WaitingForDocxDocument } from "@/components/chat/chat-approval-context";

import {
  getDocxEditBlockReason,
  getDocxEditSafety,
} from "./docx-browser-editor.logic";
import type { DocxEditModeResult } from "./docx-browser-editor.logic";
import { DocxEditSurface } from "./docx-edit-surface";

type DocxEditorAiOverlayProps = {
  waitingForDraft: boolean;
  canSafelyEdit: boolean | undefined;
  canUnlock: boolean;
  /** The editor the overlay's AI tools and review stepper act on. */
  children: ReactElement;
  citationCheckCard: ReactNode;
  closing: boolean;
  onEditAttempt: () => void;
  editorRef: RefObject<DocxEditorRef | null>;
  entityId: string;
  fieldId: string;
  fileName: string;
  isUnlocked: boolean;
  requestEditMode: () => Promise<DocxEditModeResult>;
  workspaceId: string;
};

/** The file-chat overlay and the AI review stepper around the editor. */
export const DocxEditorAiOverlay = ({
  waitingForDraft,
  canSafelyEdit,
  canUnlock,
  children,
  citationCheckCard,
  closing,
  onEditAttempt,
  editorRef,
  entityId,
  fieldId,
  fileName,
  isUnlocked,
  requestEditMode,
  workspaceId,
}: DocxEditorAiOverlayProps) => (
  <div inert={closing} className="min-w-0 flex-1 overflow-hidden">
    <WaitingForDocxDocument value={waitingForDraft}>
      <FileViewerWithAI
        activeFile={{
          editable: canUnlock,
          entityId,
          fileFieldId: fieldId,
          fileName,
        }}
        docxEditable={isUnlocked}
        docxEditSafety={getDocxEditSafety({ canSafelyEdit })}
        docxEditorRef={editorRef}
        {...(waitingForDraft
          ? {}
          : {
              fileReviewBar: (
                <ReviewBar
                  applyBlockReason={getDocxEditBlockReason({ canSafelyEdit })}
                  docxEditable={isUnlocked}
                  docxEditorRef={editorRef}
                  entityId={entityId}
                  persistence={{
                    type: "workspace",
                    workspaceId,
                    fileFieldId: fieldId,
                  }}
                  requestDocxEditMode={requestEditMode}
                />
              ),
            })}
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
    </WaitingForDocxDocument>
  </div>
);
