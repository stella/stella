import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  type FrozenRestorationManifestEntry,
  planDecisionBodyRestoration,
  restorationDigest,
  restorationManifestSchema,
  type RestorationObservation,
  type RestorationPlanReader,
} from "@/api/scripts/decision-body-restoration-plan";

const rootId = "00000000-0000-4000-8000-000000000001";
const companionId = "00000000-0000-4000-8000-000000000002";
const holderId = "00000000-0000-4000-8000-000000000003";
const entry: FrozenRestorationManifestEntry = {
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
const observation = (id: string): RestorationObservation => ({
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
const reader = (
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

describe("bounded body restoration plan", () => {
  test("rejects duplicate ids, unconfirmed classifications and extra apply inputs", () => {
    expect(v.safeParse(restorationManifestSchema, [entry, entry]).success).toBe(
      false,
    );
    expect(
      v.safeParse(restorationManifestSchema, [
        {
          ...entry,
          classification: { ...entry.classification, type: "no-header" },
        },
      ]).success,
    ).toBe(false);
    expect(
      v.safeParse(restorationManifestSchema, [{ ...entry, apply: true }])
        .success,
    ).toBe(false);
  });
  test("plan reads a missing hash and publisher identity, then freezes them for review", async () => {
    const result = await planDecisionBodyRestoration(
      { ...entry, expectedContentHash: null, publisher: null },
      reader(),
    );
    expect(result.outcome).toBe("requires-companion-body-review");
    if (!("entry" in result)) {
      return;
    }
    expect(result.entry.expectedContentHash).toBe(entry.expectedContentHash);
    expect(result.contentHashSource).toBe("observed-at-plan");
  });
  test("a stale hash reads no body or companion", async () => {
    let extraReads = 0;
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async () => ({
          ...observation(rootId),
          contentHash: "c".repeat(64),
        }),
        companions: async () => {
          extraReads += 1;
          return [];
        },
        text: async () => {
          extraReads += 1;
          return "";
        },
      }),
    );
    expect(result.outcome).toBe("hash-changed");
    expect(extraReads).toBe(0);
  });
  test("same hash with a changed publisher identity is refused", async () => {
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async () => ({
          ...observation(rootId),
          identity: {
            ...entry.publisher,
            documentUrl: "https://example.org/new.pdf",
          },
        }),
      }),
    );
    expect(result.outcome).toBe("identity-changed");
  });
  test("classification evidence must match the current stored opening", async () => {
    const result = await planDecisionBodyRestoration(
      entry,
      reader({ text: async () => "Another opening" }),
    );
    expect(result.outcome).toBe("classification-evidence-changed");
  });
  test("a missing or ambiguous companion never produces a withdrawal proposal", async () => {
    for (const ids of [[], [companionId, holderId]]) {
      const result = await planDecisionBodyRestoration(
        entry,
        reader({ companions: async () => ids }),
      );
      expect(result.outcome).toBe("needs-companion-ingest");
      expect("pages" in result).toBe(false);
    }
  });
  test("deduplicates holders and records all affected pages with private evidence", async () => {
    const result = await planDecisionBodyRestoration(
      entry,
      reader({ holders: async () => [holderId, holderId] }),
    );
    expect(result.outcome).toBe("requires-companion-body-review");
    if (!("pages" in result)) {
      return;
    }
    expect(result.readerVisiblePageCount).toBe(2);
    expect(result.pages).toHaveLength(2);
    expect(result.pages.at(0)?.evidence.first300Characters).toHaveLength(300);
    expect(result.cost.derivedRowDeletes).toBe(10);
    expect(result.cost.publisherRequestsFirstAttempt).toBe(1);
    expect(result.cost.sharedPackDeletes).toBe(0);
    expect(result.planSha256).toMatch(/^[a-f0-9]{64}$/u);
  });
  test("a row or holder-set change during evidence reads invalidates the plan", async () => {
    let changed = false;
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async (id) => ({
          ...observation(id),
          rowFingerprint: changed ? "new" : id,
        }),
        text: async () => {
          changed = true;
          return "Opening ".repeat(100);
        },
      }),
    );
    expect(result.outcome).toBe("snapshot-changed");
    let holderReads = 0;
    const holderResult = await planDecisionBodyRestoration(
      entry,
      reader({
        holders: async () => (++holderReads === 1 ? [holderId] : []),
      }),
    );
    expect(holderResult.outcome).toBe("holder-changed");
  });
  test("derived counts changing without a canonical revision invalidate the proposal", async () => {
    let captured = false;
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async (id) => ({
          ...observation(id),
          counts: { outgoingCitations: captured ? 9 : 2 },
        }),
        text: async () => {
          captured = true;
          return "Opening ".repeat(100);
        },
      }),
    );
    expect(result.outcome).toBe("snapshot-changed");
  });
});
