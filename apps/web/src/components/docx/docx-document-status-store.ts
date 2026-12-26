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
import type { DocxEditorSurface } from "./use-docx-editor-viewport";

/** The shared session the document is open in. */
export type DocxDocumentRoom = {
  awareness: Awareness;
  /** Finishes the session and closes the document. */
  leave: () => Promise<boolean>;
};

export type DocxDocumentReport = {
  room: DocxDocumentRoom | null;
  status: DocxDocumentStatus | null;
  surface: DocxEditorSurface;
};

type DocxDocumentStatusStore = {
  reports: Readonly<Record<string, DocxDocumentReport>>;
  setReport: (hostKey: string, report: DocxDocumentReport) => void;
  clearReport: (hostKey: string) => void;
};

export const useDocxDocumentStatusStore = create<DocxDocumentStatusStore>()(
  (set) => ({
    reports: {},
    setReport: (hostKey, report) => {
      set((state) => ({ reports: { ...state.reports, [hostKey]: report } }));
    },
    clearReport: (hostKey) => {
      set((state) => {
        const { [hostKey]: _cleared, ...reports } = state.reports;
        return { reports };
      });
    },
  }),
);

type UseReportDocxDocumentOptions = {
  awareness: Awareness | null;
  hostKey: string;
  leave: () => Promise<boolean>;
  status: DocxDocumentStatus | null;
  surface: DocxEditorSurface;
};

export const useReportDocxDocument = ({
  awareness,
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
      room: awareness === null ? null : { awareness, leave: leaveRoom },
      status,
      surface,
    });
  }, [awareness, hostKey, leaveRoom, setReport, status, surface]);

  // Apart from the report itself, so a change never shows an empty header.
  useExternalSyncEffect(
    () => () => clearReport(hostKey),
    [clearReport, hostKey],
  );
};
