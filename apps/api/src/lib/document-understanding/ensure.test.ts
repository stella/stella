import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { descriptionRunBell } from "@/api/lib/document-understanding/description-bell";
import {
  awaitDocumentDescriptions,
  ensureDocumentUnderstanding,
} from "@/api/lib/document-understanding/ensure";
import {
  DOCUMENT_DESCRIPTION_VERSION,
  documentUnderstandingLayerState,
} from "@/api/lib/document-understanding/layers";
import type { DocumentDescriptionRead } from "@/api/lib/document-understanding/read-record";
import type { DescriptionRunRequest } from "@/api/lib/document-understanding/request-description";

const ORG = toSafeId<"organization">("org_ensure");
const USER = toSafeId<"user">("user_ensure");
const WORKSPACE = toSafeId<"workspace">("0190a8f1-0000-7000-8000-000000000001");
const versionId = (n: number) =>
  toSafeId<"entityVersion">(`0190a8f1-0000-7000-8000-00000000010${String(n)}`);

const description = {
  summary: "A lease.",
  sections: [],
  documentType: null,
  input: {
    textChars: 8,
    readChars: 8,
    textTruncated: false,
    headingsOmitted: 0,
    documentTypes: "listed" as const,
  },
  execution: null,
};

const recordOf = (
  n: number,
  state: "ready" | "stale" | "missing",
): DocumentDescriptionRead => ({
  entityId: toSafeId<"entity">(
    `0190a8f1-0000-7000-8000-00000000020${String(n)}`,
  ),
  entityVersionId: versionId(n),
  fieldId: toSafeId<"field">(`0190a8f1-0000-7000-8000-00000000030${String(n)}`),
  sourceFileId: `0190a8f1-0000-7000-8000-00000000040${String(n)}`,
  sourceSha256Hex: String(n).repeat(64),
  workspaceId: WORKSPACE,
  description:
    state === "missing"
      ? { state }
      : {
          state,
          version: DOCUMENT_DESCRIPTION_VERSION,
          builtAt: new Date("2026-12-01T10:00:00Z"),
          content: description,
        },
});

const runId = (n: number) =>
  toSafeId<"documentProcessingRun">(
    `0190a8f1-0000-7000-8000-00000000050${String(n)}`,
  );

describe("ensuring descriptions", () => {
  test("requests only the missing and stale ones, as the member", async () => {
    const requested: DescriptionRunRequest[] = [];
    const ensured = await ensureDocumentUnderstanding({
      entityVersionIds: [versionId(1), versionId(2), versionId(3)],
      layers: ["description"],
      member: { organizationId: ORG, userId: USER },
      readRecords: async () =>
        await Promise.resolve([
          recordOf(1, "ready"),
          recordOf(2, "missing"),
          recordOf(3, "stale"),
        ]),
      requestRuns: async (requests) => {
        requested.push(...requests);
        return await Promise.resolve(requests.map((_, index) => runId(index)));
      },
    });
    expect(requested.map((request) => request.entityVersionId)).toEqual([
      versionId(2),
      versionId(3),
    ]);
    expect(requested.every((request) => request.requestedBy === USER)).toBe(
      true,
    );
    expect(requested.every((request) => request.organizationId === ORG)).toBe(
      true,
    );
    expect(ensured.pendingRunIds).toHaveLength(2);
  });

  test("asks for nothing when every description is current", async () => {
    let asked = false;
    const ensured = await ensureDocumentUnderstanding({
      entityVersionIds: [versionId(1)],
      layers: ["description"],
      member: { organizationId: ORG, userId: USER },
      readRecords: async () => await Promise.resolve([recordOf(1, "ready")]),
      requestRuns: async (requests) => {
        asked = requests.length > 0;
        return await Promise.resolve([]);
      },
    });
    expect(asked).toBe(false);
    expect(ensured.pendingRunIds).toEqual([]);
  });

  test("a description built by an older prompt version is stale", () => {
    expect(
      documentUnderstandingLayerState("description", {
        hasContent: true,
        version: DOCUMENT_DESCRIPTION_VERSION - 1,
      }),
    ).toBe("stale");
  });
});

describe("waiting for descriptions", () => {
  test("reads again when a run rings, and returns once all are ready", async () => {
    const pending = runId(7);
    let reads = 0;
    const waiting = awaitDocumentDescriptions({
      anyUnderWay: async () => await Promise.resolve(true),
      ensured: { records: [recordOf(1, "missing")], pendingRunIds: [pending] },
      entityVersionIds: [versionId(1)],
      readRecords: async () => {
        reads += 1;
        return await Promise.resolve([recordOf(1, "ready")]);
      },
      timeoutMs: 60_000,
      signal: new AbortController().signal,
    });
    descriptionRunBell().ring(pending);
    const records = await waiting;
    expect(reads).toBe(1);
    expect(records.map((record) => record.description.state)).toEqual([
      "ready",
    ]);
  });

  test("gives up at its bound with what it last read", async () => {
    let now = 0;
    const records = await awaitDocumentDescriptions({
      anyUnderWay: async () => await Promise.resolve(true),
      ensured: { records: [recordOf(1, "missing")], pendingRunIds: [runId(8)] },
      entityVersionIds: [versionId(1)],
      readRecords: async () => {
        // Each read happens after a wait that the bound ended.
        now += 25;
        return await Promise.resolve([recordOf(1, "missing")]);
      },
      timeoutMs: 20, // timeout under test
      signal: new AbortController().signal,
      now: () => now,
    });
    expect(records.map((record) => record.description.state)).toEqual([
      "missing",
    ]);
  });

  test("returns the last read when a read outlasts the bound", async () => {
    const records = await awaitDocumentDescriptions({
      anyUnderWay: async () => await Promise.resolve(true),
      ensured: { records: [recordOf(1, "missing")], pendingRunIds: [runId(9)] },
      entityVersionIds: [versionId(1)],
      // A read that never answers.
      readRecords: async () =>
        await Promise.withResolvers<DocumentDescriptionRead[]>().promise,
      timeoutMs: 20, // timeout under test
      signal: new AbortController().signal,
    });
    expect(records.map((record) => record.description.state)).toEqual([
      "missing",
    ]);
  });

  test("ends once every run settled, however it did, with what was recorded", async () => {
    const pending = [runId(1), runId(2)];
    let underWay = true;
    const waiting = awaitDocumentDescriptions({
      ensured: {
        records: [recordOf(1, "missing"), recordOf(2, "missing")],
        pendingRunIds: pending,
      },
      entityVersionIds: [versionId(1), versionId(2)],
      anyUnderWay: async () => {
        const answer = underWay;
        // The one described rings first, the cancelled one after it.
        underWay = false;
        descriptionRunBell().ring(runId(2));
        return await Promise.resolve(answer);
      },
      readRecords: async () =>
        await Promise.resolve([recordOf(1, "ready"), recordOf(2, "missing")]),
      timeoutMs: 60_000,
      signal: new AbortController().signal,
    });
    expect((await waiting).map((record) => record.description.state)).toEqual([
      "ready",
      "missing",
    ]);
  });

  test("does not wait when nothing was requested", async () => {
    let reads = 0;
    const records = await awaitDocumentDescriptions({
      anyUnderWay: async () => await Promise.resolve(true),
      ensured: { records: [recordOf(1, "ready")], pendingRunIds: [] },
      entityVersionIds: [versionId(1)],
      readRecords: async () => {
        reads += 1;
        return await Promise.resolve([]);
      },
      timeoutMs: 60_000,
      signal: new AbortController().signal,
    });
    expect(reads).toBe(0);
    expect(records).toHaveLength(1);
  });
});
