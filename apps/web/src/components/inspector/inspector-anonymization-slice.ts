import type {
  AnonymizationMatchSnapshot,
  InspectorAnonymizationSet,
  InspectorAnonymizationStore,
} from "@/components/inspector/inspector-store-types";

export const EMPTY_ANONYMIZATION_MATCH_SNAPSHOT: AnonymizationMatchSnapshot = {
  totalMatches: 0,
  countByCanonical: new Map(),
  labelByCanonical: new Map(),
};

const omitRecordKey = <T>(
  record: Record<string, T>,
  key: string,
): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));

const setPipelineStatus = (
  set: InspectorAnonymizationSet,
  fieldId: string,
  status: InspectorAnonymizationStore["anonymizationPipelineStatusByFieldId"][string],
) =>
  set((state) =>
    state.anonymizationPipelineStatusByFieldId[fieldId] === status
      ? state
      : {
          anonymizationPipelineStatusByFieldId: {
            ...state.anonymizationPipelineStatusByFieldId,
            [fieldId]: status,
          },
        },
  );

const EMPTY_ANONYMIZATION_SELECTION: InspectorAnonymizationStore["anonymizationSelection"] =
  {
    canonical: null,
    label: null,
    source: null,
    fieldId: null,
    seq: 0,
  };

const createSelectionActions = (
  set: InspectorAnonymizationSet,
): Pick<
  InspectorAnonymizationStore,
  "selectionActions" | "registerSelectionAction"
> => ({
  selectionActions: new Map(),
  registerSelectionAction: (fieldId, action) => {
    set(({ selectionActions }) => ({
      selectionActions: new Map(selectionActions).set(fieldId, action),
    }));
    return () =>
      set((state) => {
        if (state.selectionActions.get(fieldId) !== action) {
          return state;
        }
        const selectionActions = new Map(state.selectionActions);
        selectionActions.delete(fieldId);
        return { selectionActions };
      });
  },
});

export const createInspectorAnonymizationSlice = (
  set: InspectorAnonymizationSet,
): InspectorAnonymizationStore => ({
  ...createSelectionActions(set),
  anonymizationActiveMountCount: 0,
  documentTextSelectionByFieldId: {},
  anonymizationMatchesByFieldId: {},
  anonymizationPipelineStatusByFieldId: {},
  anonymizationRetryByFieldId: {},
  anonymizationDetectionsByFieldId: {},
  anonymizationSelection: EMPTY_ANONYMIZATION_SELECTION,

  acquireAnonymizationActive: () =>
    set((state) => ({
      anonymizationActiveMountCount: state.anonymizationActiveMountCount + 1,
    })),

  releaseAnonymizationActive: () =>
    set((state) => ({
      anonymizationActiveMountCount: Math.max(
        0,
        state.anonymizationActiveMountCount - 1,
      ),
    })),

  publishDocumentTextSelection: (fieldId, text) =>
    set((state) => {
      const previous = state.documentTextSelectionByFieldId[fieldId];
      return {
        documentTextSelectionByFieldId: {
          ...state.documentTextSelectionByFieldId,
          [fieldId]: {
            text,
            seq: (previous?.seq ?? 0) + 1,
          },
        },
      };
    }),

  clearDocumentTextSelection: (fieldId) =>
    set((state) => {
      if (!(fieldId in state.documentTextSelectionByFieldId)) {
        return state;
      }
      return {
        documentTextSelectionByFieldId: omitRecordKey(
          state.documentTextSelectionByFieldId,
          fieldId,
        ),
      };
    }),

  publishAnonymizationMatches: (fieldId, snapshot) =>
    set((state) => ({
      anonymizationMatchesByFieldId: {
        ...state.anonymizationMatchesByFieldId,
        [fieldId]: snapshot,
      },
    })),

  markAnonymizationPipelineStarted: (fieldId) =>
    setPipelineStatus(set, fieldId, "running"),

  markAnonymizationPipelineRan: (fieldId) =>
    setPipelineStatus(set, fieldId, "ready"),

  markAnonymizationPipelineNoText: (fieldId) =>
    set((state) => {
      const alreadyNoText =
        state.anonymizationPipelineStatusByFieldId[fieldId] === "no-text";
      const hasMatches = fieldId in state.anonymizationMatchesByFieldId;
      if (alreadyNoText && !hasMatches) {
        return state;
      }
      return {
        anonymizationPipelineStatusByFieldId: {
          ...state.anonymizationPipelineStatusByFieldId,
          [fieldId]: "no-text",
        },
        ...(hasMatches
          ? {
              anonymizationMatchesByFieldId: omitRecordKey(
                state.anonymizationMatchesByFieldId,
                fieldId,
              ),
            }
          : {}),
      };
    }),

  markAnonymizationPipelineFailed: (fieldId) =>
    setPipelineStatus(set, fieldId, "error"),

  retryAnonymizationPipeline: (fieldId) => {
    const retries: (() => void)[] = [];
    set((state) => {
      const registrations = state.anonymizationDetectionsByFieldId[fieldId];
      if (registrations !== undefined) {
        for (const registration of registrations) {
          retries.push(registration.retry);
        }
      }
      return {
        anonymizationPipelineStatusByFieldId: {
          ...state.anonymizationPipelineStatusByFieldId,
          [fieldId]: "idle",
        },
        anonymizationRetryByFieldId: {
          ...state.anonymizationRetryByFieldId,
          [fieldId]: (state.anonymizationRetryByFieldId[fieldId] ?? 0) + 1,
        },
      };
    });
    for (const retry of retries) {
      retry();
    }
  },

  clearAnonymizationMatches: (fieldId) =>
    set((state) => {
      // Another mounted editor still owns this field's live detection.
      if (fieldId in state.anonymizationDetectionsByFieldId) {
        return state;
      }
      if (
        !(fieldId in state.anonymizationMatchesByFieldId) &&
        !(fieldId in state.anonymizationPipelineStatusByFieldId) &&
        !(fieldId in state.anonymizationRetryByFieldId)
      ) {
        return state;
      }
      return {
        anonymizationMatchesByFieldId: omitRecordKey(
          state.anonymizationMatchesByFieldId,
          fieldId,
        ),
        anonymizationPipelineStatusByFieldId: omitRecordKey(
          state.anonymizationPipelineStatusByFieldId,
          fieldId,
        ),
        anonymizationRetryByFieldId: omitRecordKey(
          state.anonymizationRetryByFieldId,
          fieldId,
        ),
      };
    }),

  // Stored as arrays so functions are kept by reference and identity removal
  // stays explicit without relying on Set mutation.
  registerAnonymizationDetection: (fieldId, registration) =>
    set((state) => {
      const confirms = state.anonymizationDetectionsByFieldId[fieldId];
      if (confirms === undefined) {
        return {
          anonymizationDetectionsByFieldId: {
            ...state.anonymizationDetectionsByFieldId,
            [fieldId]: [registration],
          },
        };
      }
      if (confirms.some((entry) => entry.confirm === registration.confirm)) {
        return state;
      }
      return {
        anonymizationDetectionsByFieldId: {
          ...state.anonymizationDetectionsByFieldId,
          [fieldId]: [...confirms, registration],
        },
      };
    }),

  unregisterAnonymizationDetection: (fieldId, confirm) =>
    set((state) => {
      const confirms = state.anonymizationDetectionsByFieldId[fieldId];
      if (confirms === undefined) {
        return state;
      }
      const remaining = confirms.filter((entry) => entry.confirm !== confirm);
      if (remaining.length > 0) {
        return {
          anonymizationDetectionsByFieldId: {
            ...state.anonymizationDetectionsByFieldId,
            [fieldId]: remaining,
          },
        };
      }
      return {
        anonymizationDetectionsByFieldId: omitRecordKey(
          state.anonymizationDetectionsByFieldId,
          fieldId,
        ),
      };
    }),

  selectAnonymizationTerm: (canonical, label, source, fieldId) =>
    set((state) => ({
      anonymizationSelection: {
        canonical,
        label,
        source,
        fieldId,
        seq: state.anonymizationSelection.seq + 1,
      },
    })),

  clearAnonymizationSelection: () =>
    set({ anonymizationSelection: EMPTY_ANONYMIZATION_SELECTION }),
});
