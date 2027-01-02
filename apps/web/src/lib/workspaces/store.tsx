import { create } from "zustand";

import type { BoundingBox } from "@/lib/api-contract";
import type { JustificationId, WorkspaceJustification } from "@/lib/types";

type ActiveJustification = {
  id: string;
  pageNumber: number;
};

type FolderState = {
  allExpanded: boolean;
  hasFolders: boolean;
  toggleVersion: number;
};

type PdfViewerState = {
  activePropertyId: string | null;
  pendingAnonymizeEntityId: number | null;
  scaleOffset: number;
  sidebar: "none" | "entity" | "anonymize";
};

/** The folder a files view shows, `null` for the whole matter. */
export type FilesystemFolder = { viewId: string; folderId: string | null };

type State = {
  pendingBoundingBoxIds: Set<string>;
  justifications: WorkspaceJustification[];
  extractionPreviews: Map<string, string>;
  activeJustification: ActiveJustification | null;
  pdfPageCount: number;
  pdfViewer: PdfViewerState;
  folderState: FolderState;
  filesystemSelectedIds: Set<string>;
  filesystemFolder: FilesystemFolder | null;
  expandedTableRowEntityId: string | null;
};

type Actions = {
  syncJustifications: (justifications: WorkspaceJustification[]) => void;
  clearJustifications: () => void;
  getJustifications: (
    justificationIds: JustificationId[],
  ) => WorkspaceJustification[];
  getExtractionPreview: (entityId: string, propertyId: string) => string | null;
  setExtractionPreview: (preview: {
    entityId: string;
    propertyId: string;
    answer: string;
  }) => void;
  clearExtractionPreview: (entityId: string, propertyId: string) => void;
  clearExtractionPreviews: () => void;
  setJustificationBoundingBoxes: (
    justificationId: string,
    boundingesBox: { version: number; boxes: BoundingBox[] },
  ) => void;
  setPendingBoundingBoxId: (
    justificationId: string,
    action: "add" | "remove",
  ) => void;
  setActiveJustification: (justification: ActiveJustification | null) => void;
  setPdfPageCount: (count: number) => void;
  setPdfActivePropertyId: (propertyId: string | null) => void;
  setPendingAnonymizeEntityId: (entityId: number | null) => void;
  setPdfScaleOffset: (scaleOffset: number) => void;
  setPdfSidebar: (sidebar: PdfViewerState["sidebar"]) => void;
  setPdfViewerState: (state: Partial<PdfViewerState>) => void;
  resetPdfViewerState: () => void;
  setFolderState: (state: Omit<FolderState, "toggleVersion">) => void;
  toggleAllFolders: () => void;
  setFilesystemSelectedIds: (selectedIds: Set<string>) => void;
  clearFilesystemSelectedIds: () => void;
  setFilesystemFolder: (folder: FilesystemFolder | null) => void;
  setExpandedTableRowEntityId: (entityId: string | null) => void;
};

const initialPdfViewerState = (): PdfViewerState => ({
  activePropertyId: null,
  pendingAnonymizeEntityId: null,
  scaleOffset: 0,
  sidebar: "entity",
});

const extractionPreviewKey = (entityId: string, propertyId: string) =>
  `${entityId}:${propertyId}`;

// One `fieldId -> justification` index per `justifications` array, memoized on
// the array reference. Updates hand out a fresh `justifications` array only
// when the collection actually changes, so the index is rebuilt once per change
// and shared by every reader instead of each AI cell rescanning the whole array
// on every store tick. The WeakMap lets a superseded array's index be collected
// with it.
const justificationByFieldCache = new WeakMap<
  WorkspaceJustification[],
  Map<string, WorkspaceJustification>
>();

/**
 * O(1) justification-by-field lookup for store selectors. Returns a
 * referentially stable justification (or `undefined`), so a selector built on
 * it only re-renders when that field's justification changes. First match wins,
 * matching the previous `justifications.find((j) => j.fieldId === id)`.
 */
export const selectJustificationByFieldId = (
  justifications: WorkspaceJustification[],
  fieldId: string | null | undefined,
): WorkspaceJustification | undefined => {
  if (fieldId === null || fieldId === undefined) {
    return undefined;
  }
  let index = justificationByFieldCache.get(justifications);
  if (index === undefined) {
    index = new Map<string, WorkspaceJustification>();
    for (const justification of justifications) {
      if (!index.has(justification.fieldId)) {
        index.set(justification.fieldId, justification);
      }
    }
    justificationByFieldCache.set(justifications, index);
  }
  return index.get(fieldId);
};

export const useWorkspaceStore = create<State & Actions>()((set, get) => ({
  pendingBoundingBoxIds: new Set(),
  justifications: [],
  extractionPreviews: new Map(),
  activeJustification: null,
  pdfPageCount: 0,
  pdfViewer: initialPdfViewerState(),
  folderState: {
    allExpanded: false,
    hasFolders: false,
    toggleVersion: 0,
  },
  filesystemSelectedIds: new Set(),
  filesystemFolder: null,
  expandedTableRowEntityId: null,

  syncJustifications: (justifications) =>
    set((state) => {
      const justificationsById = new Map(
        state.justifications.map((justification) => [
          justification.id,
          justification,
        ]),
      );

      let nextPendingBoundingBoxIds: Set<string> | null = null;
      for (const justification of justifications) {
        if (
          state.pendingBoundingBoxIds.has(justification.id) &&
          justification.boundingBoxes
        ) {
          nextPendingBoundingBoxIds ??= new Set(state.pendingBoundingBoxIds);
          nextPendingBoundingBoxIds.delete(justification.id);
        }

        justificationsById.set(justification.id, justification);
      }

      return {
        justifications: [...justificationsById.values()],
        ...(nextPendingBoundingBoxIds === null
          ? {}
          : { pendingBoundingBoxIds: nextPendingBoundingBoxIds }),
      };
    }),
  clearJustifications: () => set({ justifications: [] }),
  getJustifications: (justificationIds) => {
    const store = get();
    const map = new Map(store.justifications.map((j) => [j.id, j]));
    const justifications: WorkspaceJustification[] = [];

    for (const justificationId of justificationIds) {
      const justification = map.get(justificationId);
      if (justification) {
        justifications.push(justification);
      }
    }

    return justifications;
  },
  getExtractionPreview: (entityId, propertyId) =>
    get().extractionPreviews.get(extractionPreviewKey(entityId, propertyId)) ??
    null,
  setExtractionPreview: ({ entityId, propertyId, answer }) =>
    set((state) => {
      const key = extractionPreviewKey(entityId, propertyId);
      if (state.extractionPreviews.get(key) === answer) {
        return state;
      }
      const next = new Map(state.extractionPreviews);
      next.set(key, answer);
      return { extractionPreviews: next };
    }),
  clearExtractionPreview: (entityId, propertyId) =>
    set((state) => {
      const key = extractionPreviewKey(entityId, propertyId);
      if (!state.extractionPreviews.has(key)) {
        return state;
      }
      const next = new Map(state.extractionPreviews);
      next.delete(key);
      return { extractionPreviews: next };
    }),
  clearExtractionPreviews: () => set({ extractionPreviews: new Map() }),
  setJustificationBoundingBoxes: (justificationId, boundingBoxes) =>
    set((state) => {
      const index = state.justifications.findIndex(
        (j) => j.id === justificationId,
      );
      if (index === -1) {
        return state;
      }
      return {
        justifications: state.justifications.map((justification, current) =>
          current === index
            ? { ...justification, boundingBoxes }
            : justification,
        ),
      };
    }),
  setPendingBoundingBoxId: (justificationId, action) =>
    set((state) => {
      if (action === "add") {
        if (state.pendingBoundingBoxIds.has(justificationId)) {
          return state;
        }
        const next = new Set(state.pendingBoundingBoxIds);
        next.add(justificationId);
        return { pendingBoundingBoxIds: next };
      }
      if (!state.pendingBoundingBoxIds.has(justificationId)) {
        return state;
      }
      const next = new Set(state.pendingBoundingBoxIds);
      next.delete(justificationId);
      return { pendingBoundingBoxIds: next };
    }),
  setActiveJustification: (justification) =>
    set({ activeJustification: justification }),
  setPdfPageCount: (count) => set({ pdfPageCount: count }),
  setPdfActivePropertyId: (propertyId) =>
    set((state) =>
      state.pdfViewer.activePropertyId === propertyId
        ? state
        : { pdfViewer: { ...state.pdfViewer, activePropertyId: propertyId } },
    ),
  setPendingAnonymizeEntityId: (entityId) =>
    set((state) =>
      state.pdfViewer.pendingAnonymizeEntityId === entityId
        ? state
        : {
            pdfViewer: {
              ...state.pdfViewer,
              pendingAnonymizeEntityId: entityId,
            },
          },
    ),
  setPdfScaleOffset: (scaleOffset) =>
    set((state) =>
      state.pdfViewer.scaleOffset === scaleOffset
        ? state
        : { pdfViewer: { ...state.pdfViewer, scaleOffset } },
    ),
  setPdfSidebar: (sidebar) =>
    set((state) =>
      state.pdfViewer.sidebar === sidebar
        ? state
        : { pdfViewer: { ...state.pdfViewer, sidebar } },
    ),
  setPdfViewerState: (pdfViewer) =>
    set((state) => ({
      pdfViewer: { ...state.pdfViewer, ...pdfViewer },
    })),
  resetPdfViewerState: () => set({ pdfViewer: initialPdfViewerState() }),
  setFolderState: ({ allExpanded, hasFolders }) =>
    set((state) =>
      state.folderState.allExpanded === allExpanded &&
      state.folderState.hasFolders === hasFolders
        ? state
        : {
            folderState: { ...state.folderState, allExpanded, hasFolders },
          },
    ),
  toggleAllFolders: () =>
    set((state) => ({
      folderState: {
        ...state.folderState,
        toggleVersion: state.folderState.toggleVersion + 1,
      },
    })),
  setFilesystemSelectedIds: (selectedIds) =>
    set({ filesystemSelectedIds: new Set(selectedIds) }),
  clearFilesystemSelectedIds: () => set({ filesystemSelectedIds: new Set() }),
  setFilesystemFolder: (filesystemFolder) => set({ filesystemFolder }),
  setExpandedTableRowEntityId: (entityId) =>
    set((state) =>
      state.expandedTableRowEntityId === entityId
        ? state
        : { expandedTableRowEntityId: entityId },
    ),
}));
