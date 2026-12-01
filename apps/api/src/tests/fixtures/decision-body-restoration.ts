import { restorationDigest, type FrozenRestorationManifestEntry, type RestorationObservation, type RestorationPlanReader } from "@/api/scripts/decision-body-restoration-plan";

export const rootId = "00000000-0000-4000-8000-000000000001";
export const companionId = "00000000-0000-4000-8000-000000000002";
export const holderId = "00000000-0000-4000-8000-000000000003";
export const entry: FrozenRestorationManifestEntry = {
  decisionId: rootId,
  expectedContentHash: "a".repeat(64),
  publisher: {
    sourceId: "00000000-0000-4000-8000-000000000004",
    sourceDocumentId: "publisher-document",
    sourceRawS3Key: "raw/own.json",
    documentUrl: "https://example.org/own.pdf",
    courtId: "court-one",
    caseNumber: "1/2024",
    language: "sk",
  },
  classification: {
    type: "clear-conflict",
    evidenceSha256: "b".repeat(64),
    openingSha256: restorationDigest("Opening ".repeat(100).slice(0, 190)),
    attachedCourtId: "court-two",
    recordCourtId: "court-one",
    recordDocket: "1/2024",
  },
};
export const observation = (id: string): RestorationObservation => ({
  id,
  identity: {
    ...entry.publisher,
    courtId: id === companionId ? "court-two" : "court-one",
  },
  adapterKey: "sk-courts",
  contentHash: entry.expectedContentHash,
  rowFingerprint: id,
  pointers: [`objects/${id}`, null, null],
  uploadPointers: [],
  payloadAddressPresent: true,
  counts: { outgoingCitations: 2, provisionRows: 3 },
  hasAnalysis: true,
  published: true,
  provisionState: { generation: "3" },
});
export const reader = (
  overrides: Partial<RestorationPlanReader> = {},
): RestorationPlanReader => ({
  observe: async (id) => observation(id),
  companions: async () => [companionId],
  holders: async () => [holderId],
  text: async () => "Opening ".repeat(100),
  pointerKind: () => "object",
  requestIntervalMs: 500,
  ...overrides,
});
