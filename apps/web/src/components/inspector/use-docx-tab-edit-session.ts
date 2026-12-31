import { useCallback, useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { DocxCompatibility } from "@stll/folio-react";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { getDocxEditBlockReason } from "@/components/docx/docx-browser-editor.logic";
import type { DocxReadingPosition } from "@/components/docx/docx-reading-position";
import type { DocxBrowserEditorActions } from "@/components/docx/use-docx-browser-editor-actions";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import type {
  FileTab,
  InspectorTab,
} from "@/components/inspector/inspector-tabs-store";

type UseDocxTabEditSessionOptions = {
  tabs: readonly InspectorTab[];
};

export const useDocxTabEditSession = ({
  tabs,
}: UseDocxTabEditSessionOptions) => {
  const t = useTranslations();
  const [editingDocxTabId, setEditingDocxTabId] = useState<string | null>(null);
  const docxActionsRef = useRef(new Map<string, DocxBrowserEditorActions>());
  const [docxPositionByTab, setDocxPositionByTab] = useState<
    Map<string, DocxReadingPosition>
  >(() => new Map());
  const [docxCompatibilityByTab, setDocxCompatibilityByTab] = useState<
    Map<string, DocxCompatibility>
  >(() => new Map());

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const handleStartDocxEdit = useCallback(
    (tabId: string) => {
      const compatibility = docxCompatibilityByTab.get(tabId);
      const blockReason = getDocxEditBlockReason({
        canSafelyEdit: compatibility?.canSafelyEdit,
      });
      if (blockReason === "pendingCompatibility") {
        stellaToast.info(t("folio.checkingDocxEditTitle"), {
          description: t("folio.checkingDocxEditDescription"),
        });
        return;
      }

      if (blockReason === "unsafe") {
        // Editing is blocked because Folio can't safely rewrite this DOCX. The
        // block is surfaced quietly on the composer's edit-mode control (a
        // "View only" chip) instead of a disruptive toast; just stay locked.
        return;
      }

      setEditingDocxTabId(tabId);
      docxActionsRef.current.get(tabId)?.unlock();
    },
    [docxCompatibilityByTab, t],
  );

  const pendingDocxEditTabId = useInspectorCommandStore(
    (s) => s.pendingDocxEditTabId,
  );
  const clearDocxEditRequest = useInspectorCommandStore(
    (s) => s.clearDocxEditRequest,
  );
  useExternalSyncEffect(() => {
    if (pendingDocxEditTabId === null) {
      return;
    }
    const target = tabs.find(
      (candidate): candidate is FileTab =>
        candidate.type === "pdf" && candidate.id === pendingDocxEditTabId,
    );
    if (!target || target.mimeType !== DOCX_MIME_TYPE) {
      return;
    }
    if (editingDocxTabId === target.id) {
      clearDocxEditRequest();
      return;
    }
    const compatibility = docxCompatibilityByTab.get(target.id);
    // Wait for the compatibility check to finish — map gets the
    // entry only once the probe lands. The direct-click and
    // requestEditMode paths in docx-browser-editor already queue
    // silently via inspector.requestDocxEdit, so the toast that used
    // to fire prematurely no longer triggers from those paths.
    if (!compatibility) {
      return;
    }
    // The request is consumed here, once; the edit it asks for starts as
    // the request's own callback after this commit, like a promise
    // continuation, so its state write does not run inside the effect.
    clearDocxEditRequest();
    queueMicrotask(() => {
      handleStartDocxEdit(target.id);
    });
  }, [
    pendingDocxEditTabId,
    tabs,
    editingDocxTabId,
    docxCompatibilityByTab,
    handleStartDocxEdit,
    clearDocxEditRequest,
  ]);

  return {
    docxActionsRef,
    docxPositionByTab,
    editingDocxTabId,
    setDocxCompatibilityByTab,
    setDocxPositionByTab,
    setEditingDocxTabId,
  };
};
