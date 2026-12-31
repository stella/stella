/**
 * What the hosted editor tells the header above it: how the document's saving
 * stands, who is in it, and how to leave the shared session. The editor lives
 * above the route and the panels, so the headers read it from here by the
 * editor's host key.
 */

import type { Awareness } from "y-protocols/awareness";
import { create } from "zustand";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import type { DocxDocumentStatus } from "./docx-document-status.logic";
import { docxEditorHostKey } from "./docx-editor-host.logic";
import type { DocxEditorSurface } from "./use-docx-editor-viewport";

/** The shared session the document is open in. */
export type DocxDocumentRoom = {
  awareness: Awareness;
  /** Finishes the session and closes the document. */
  leave: () => Promise<boolean>;
};

type DocxDocumentReport = {
  unreadable?: boolean;
  copyExpanded?: boolean;
  room: DocxDocumentRoom | null;
  status: DocxDocumentStatus | null;
  surface: DocxEditorSurface;
};

type DocxDocumentStatusStore = {
  reports: Readonly<Record<string, DocxDocumentReport>>;
  setReport: (hostKey: string, report: DocxDocumentReport) => void;
  toggleCopy: (hostKey: string) => void;
  clearReport: (hostKey: string) => void;
};

export const useDocxDocumentStatusStore = create<DocxDocumentStatusStore>()(
  (set) => ({
    reports: {},
    setReport: (hostKey, report) => {
      set((state) => ({ reports: { ...state.reports, [hostKey]: report } }));
    },
    toggleCopy: (hostKey) =>
      set((state) => {
        const report = state.reports[hostKey];
        if (report?.status !== "copyKept") {
          return state;
        }
        return {
          reports: {
            ...state.reports,
            [hostKey]: { ...report, copyExpanded: !report.copyExpanded },
          },
        };
      }),
    clearReport: (hostKey) => {
      set((state) => {
        const { [hostKey]: _cleared, ...reports } = state.reports;
        return { reports };
      });
    },
  }),
);

export const useUnreadableDocx = (
  workspaceId: string,
  entityId: string,
  fileFieldId: string,
) =>
  useDocxDocumentStatusStore(
    (state) =>
      state.reports[docxEditorHostKey({ workspaceId, entityId, fileFieldId })]
        ?.unreadable === true,
  );

/** Whether an edit of the document runs here, alone or in a shared session. */
export const useIsDocxEdited = (
  file: Parameters<typeof docxEditorHostKey>[0],
) =>
  useDocxDocumentStatusStore(
    (state) =>
      (state.reports[docxEditorHostKey(file)]?.status ?? null) !== null,
  );

/** A finish on its way holds the page the document is on, not a side panel. */
export const useIsDocxFinishingOnPage = (hostKey: string) =>
  useDocxDocumentStatusStore((state) => {
    const report = state.reports[hostKey];
    return report?.surface === "fullView" && report.status === "finishing";
  });

type UseReportDocxDocumentOptions = {
  unreadable?: boolean;
  openCopy?: boolean;
  awareness: Awareness | null;
  hostKey: string;
  leave: () => Promise<boolean>;
  status: DocxDocumentStatus | null;
  surface: DocxEditorSurface;
};

export const useReportDocxDocument = ({
  awareness,
  openCopy,
  unreadable = false,
  hostKey,
  leave,
  status,
  surface,
}: UseReportDocxDocumentOptions) => {
  const setReport = useDocxDocumentStatusStore((s) => s.setReport);
  const clearReport = useDocxDocumentStatusStore((s) => s.clearReport);
  const leaveRoom = useLatestCallback(leave);

  useExternalSyncEffect(() => {
    setReport(hostKey, {
      unreadable,
      copyExpanded: status === "copyKept" && openCopy === true,
      room: awareness === null ? null : { awareness, leave: leaveRoom },
      status,
      surface,
    });
  }, [
    awareness,
    unreadable,
    openCopy,
    hostKey,
    leaveRoom,
    setReport,
    status,
    surface,
  ]);

  // Apart from the report itself, so a change never shows an empty header.
  useExternalSyncEffect(
    () => () => clearReport(hostKey),
    [clearReport, hostKey],
  );
};
