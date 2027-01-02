import type {
  InspectorCommandSet,
  InspectorCommandStore,
} from "@/components/inspector/inspector-store-types";

/** Drops what was asked of a tab that is no longer among `tabIds`. */
const withoutCommandsFor = (
  state: InspectorCommandStore,
  tabIds: ReadonlySet<string>,
): Partial<InspectorCommandStore> => {
  let changed = false;
  const patch: Partial<InspectorCommandStore> = {};

  if (
    state.pendingDocxEditTabId !== null &&
    !tabIds.has(state.pendingDocxEditTabId)
  ) {
    patch.pendingDocxEditTabId = null;
    changed = true;
  }
  if (
    state.pendingRenameTabId !== null &&
    !tabIds.has(state.pendingRenameTabId)
  ) {
    patch.pendingRenameTabId = null;
    changed = true;
  }
  if (
    state.pendingCommentFocus !== null &&
    !tabIds.has(state.pendingCommentFocus.tabId)
  ) {
    patch.pendingCommentFocus = null;
    changed = true;
  }
  if (
    state.pendingBlockScroll !== null &&
    !tabIds.has(state.pendingBlockScroll.tabId)
  ) {
    patch.pendingBlockScroll = null;
    changed = true;
  }
  if (
    state.pendingDocxComment !== null &&
    !tabIds.has(state.pendingDocxComment.tabId)
  ) {
    patch.pendingDocxComment = null;
    changed = true;
  }
  if (
    state.pendingDocxPlace !== null &&
    !tabIds.has(state.pendingDocxPlace.tabId)
  ) {
    patch.pendingDocxPlace = null;
    changed = true;
  }
  if (
    state.pendingPdfPageScroll !== null &&
    !tabIds.has(state.pendingPdfPageScroll.tabId)
  ) {
    patch.pendingPdfPageScroll = null;
    changed = true;
  }
  if (state.pdfPassage !== null && !tabIds.has(state.pdfPassage.tabId)) {
    patch.pdfPassage = null;
    changed = true;
  }
  if (
    state.desktopOpenAttention !== null &&
    !tabIds.has(state.desktopOpenAttention.fieldId)
  ) {
    patch.desktopOpenAttention = null;
    changed = true;
  }
  if (
    state.pendingFileChatDraft !== null &&
    !tabIds.has(state.pendingFileChatDraft.fileFieldId)
  ) {
    patch.pendingFileChatDraft = null;
    changed = true;
  }

  return changed ? patch : state;
};

/** Commands that must survive until a lazily mounted consumer acknowledges them. */
export const createInspectorCommandSlice = (
  set: InspectorCommandSet,
): InspectorCommandStore => ({
  desktopOpenAttention: null,
  pendingRenameTabId: null,
  pendingComposerFocus: null,
  pendingCommentFocus: null,
  pendingBlockScroll: null,
  pendingDocxComment: null,
  pendingDocxPlace: null,
  blockScrollSeq: 0,
  pendingPdfPageScroll: null,
  pdfPassage: null,
  pendingDocxEditTabId: null,
  pendingFileChatDraft: null,

  requestFileChatDraft: ({ fileFieldId, handoff }) =>
    set((state) => ({
      pendingFileChatDraft: {
        fileFieldId,
        handoff,
        sequence: (state.pendingFileChatDraft?.sequence ?? 0) + 1,
      },
    })),

  clearFileChatDraft: (sequence) =>
    set((state) =>
      state.pendingFileChatDraft?.sequence === sequence
        ? { pendingFileChatDraft: null }
        : state,
    ),

  requestDesktopOpenAttention: (fieldId) =>
    set((state) => ({
      desktopOpenAttention: {
        fieldId,
        sequence: (state.desktopOpenAttention?.sequence ?? 0) + 1,
      },
    })),

  clearDesktopOpenAttention: (sequence) =>
    set((state) =>
      state.desktopOpenAttention?.sequence === sequence
        ? { desktopOpenAttention: null }
        : state,
    ),

  requestRename: (id) =>
    set((state) =>
      state.pendingRenameTabId === id ? state : { pendingRenameTabId: id },
    ),

  clearRenameRequest: () =>
    set((state) =>
      state.pendingRenameTabId === null ? state : { pendingRenameTabId: null },
    ),

  requestComposerFocus: (tabId) =>
    set((state) => ({
      pendingComposerFocus: {
        tabId,
        sequence: (state.pendingComposerFocus?.sequence ?? 0) + 1,
      },
    })),

  clearComposerFocus: (sequence) =>
    set((state) =>
      state.pendingComposerFocus?.sequence === sequence
        ? { pendingComposerFocus: null }
        : state,
    ),

  retainComposerFocusFor: (visibleTabId) =>
    set((state) =>
      state.pendingComposerFocus === null ||
      state.pendingComposerFocus.tabId === visibleTabId
        ? state
        : { pendingComposerFocus: null },
    ),

  requestCommentFocus: ({ tabId, commentId }) =>
    set((state) => ({
      pendingCommentFocus: {
        tabId,
        commentId,
        sequence: (state.pendingCommentFocus?.sequence ?? 0) + 1,
      },
    })),

  clearCommentFocus: (sequence) =>
    set((state) =>
      state.pendingCommentFocus?.sequence === sequence
        ? { pendingCommentFocus: null }
        : state,
    ),

  requestDocxEdit: (tabId) =>
    set((state) =>
      state.pendingDocxEditTabId === tabId
        ? state
        : { pendingDocxEditTabId: tabId },
    ),

  clearDocxEditRequest: () =>
    set((state) =>
      state.pendingDocxEditTabId === null
        ? state
        : { pendingDocxEditTabId: null },
    ),

  requestBlockScroll: ({ tabId, blockId, text }) =>
    set((state) => {
      const nextSeq = state.blockScrollSeq + 1;
      return {
        blockScrollSeq: nextSeq,
        pendingBlockScroll: {
          tabId,
          blockId,
          text,
          seq: nextSeq,
        },
      };
    }),

  clearPendingBlockScroll: (seq) =>
    set((state) =>
      state.pendingBlockScroll?.seq === seq
        ? { pendingBlockScroll: null }
        : state,
    ),

  requestDocxComment: ({ tabId, commentKey }) =>
    set((state) => {
      const seq = state.blockScrollSeq + 1;
      return {
        blockScrollSeq: seq,
        pendingDocxComment: { tabId, commentKey, seq },
      };
    }),

  clearPendingDocxComment: (seq) =>
    set((state) =>
      state.pendingDocxComment?.seq === seq
        ? { pendingDocxComment: null }
        : state,
    ),

  requestDocxPlace: ({ tabId, place }) =>
    set((state) => {
      const seq = state.blockScrollSeq + 1;
      return { blockScrollSeq: seq, pendingDocxPlace: { tabId, place, seq } };
    }),

  clearPendingDocxPlace: (seq) =>
    set((state) =>
      state.pendingDocxPlace?.seq === seq ? { pendingDocxPlace: null } : state,
    ),

  requestPdfPageScroll: ({ tabId, pageNumber }) =>
    set((state) => ({
      pendingPdfPageScroll: { tabId, pageNumber },
      // A page citation replaces the passage highlighted in the same file.
      ...(state.pdfPassage?.tabId === tabId ? { pdfPassage: null } : {}),
    })),

  clearPendingPdfPageScroll: () => set({ pendingPdfPageScroll: null }),

  requestPdfPassage: ({ tabId, text }) =>
    set((state) => ({
      pdfPassage: {
        tabId,
        text,
        seq: (state.pdfPassage?.seq ?? 0) + 1,
      },
    })),

  clearCommandsForMissingTabs: (tabIds) =>
    set((state) => withoutCommandsFor(state, tabIds)),
});
