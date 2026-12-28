/**
 * Tests for the pure helpers in `review-store.ts` — the review facet's
 * hide-accepted rule and the server-id reconciliation the persistence path
 * depends on.
 */

import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  queueChatReview,
  showReviewInspector,
} from "@/components/ai-suggestions/review-inspector";
import {
  acceptedInDraftOf,
  findLiveSuggestion,
  useReviewStore,
} from "@/components/ai-suggestions/review-store";
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import {
  acceptedDirectly,
  openTestDraft,
} from "@/components/docx/docx-draft-suggestions.test-fixtures";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

const stub = (
  id: string,
  status: ReviewSuggestion["status"],
  overrides: Partial<ReviewSuggestion> = {},
): ReviewSuggestion => ({
  id,
  origin: "chat",
  blockId: "b-001",
  type: "replaceInBlock",
  summary: id,
  preview: {
    type: "replaceInBlock",
    contextBefore: "",
    before: "x",
    after: "y",
    contextAfter: "",
  },
  severity: "low",
  area: "Spelling",
  status,
  applyMode: null,
  revisionIds: null,
  proposalBatchId: "proposal-1",
  undoHandle: null,
  pendingOperation: null,
  snapshot: null,
  ...overrides,
});

describe("findLiveSuggestion", () => {
  const withOp = (id: string, opId: string): ReviewSuggestion =>
    stub(id, "applying", {
      pendingOperation: {
        type: "replaceInBlock",
        id: opId,
        blockId: "b-001",
        find: "x",
        replace: "y",
      },
    });

  test("returns undefined when the session is undefined", () => {
    expect(findLiveSuggestion(undefined, "s1")).toBeUndefined();
  });

  test("fast path: matches the row still under the captured id", () => {
    const session = [
      withOp("client-1", "client-1"),
      withOp("client-2", "client-2"),
    ];
    expect(findLiveSuggestion(session, "client-1")?.id).toBe("client-1");
  });

  test("follows a reconcile rename via the stable pendingOperation.id", () => {
    // After reconcileServerIds the top-level id is the server id, but the
    // folio op keeps the original client ref — an accept that captured the
    // client ref before the persist landed must still find the row.
    const reconciled = stub("server-1", "applying", {
      persisted: true,
      pendingOperation: {
        type: "replaceInBlock",
        id: "client-1",
        blockId: "b-001",
        find: "x",
        replace: "y",
      },
    });
    const found = findLiveSuggestion([reconciled], "client-1");
    expect(found?.id).toBe("server-1");
    expect(found?.persisted).toBe(true);
  });

  test("prefers the direct id match over the op-ref match", () => {
    // A row whose op ref equals another row's current id must not shadow the
    // direct hit.
    const direct = withOp("shared", "op-a");
    const opRefCollision = withOp("other", "shared");
    const found = findLiveSuggestion([opRefCollision, direct], "shared");
    expect(found?.id).toBe("shared");
  });

  test("returns undefined when neither id nor op ref matches", () => {
    expect(findLiveSuggestion([withOp("a", "a")], "missing")).toBeUndefined();
  });
});

describe("reconcileServerIds preserves the op ref", () => {
  test("renames the top-level id but keeps pendingOperation.id as the client ref", () => {
    const entityId = "entity-reconcile-op-ref";
    const client = stub("client-1", "applying", {
      pendingOperation: {
        type: "replaceInBlock",
        id: "client-1",
        blockId: "b-001",
        find: "x",
        replace: "y",
      },
    });
    useReviewStore.getState().appendSuggestions(entityId, [client]);
    useReviewStore.getState().reconcileServerIds(entityId, {
      refToId: { "client-1": "server-1" },
      createdAt: new Date("2026-09-15T10:00:00.000Z"),
    });

    const row = useReviewStore.getState().sessions[entityId]?.at(0);
    expect(row?.id).toBe("server-1");
    expect(row?.persisted).toBe(true);
    expect(row?.createdAt).toEqual(new Date("2026-09-15T10:00:00.000Z"));
    // The invariant findLiveSuggestion relies on: the op ref survives the
    // rename, so an in-flight accept can still follow the row.
    expect(row?.pendingOperation?.id).toBe("client-1");

    useReviewStore.getState().resetSession(entityId);
  });
});

describe("chat proposals in the document inspector", () => {
  const file = {
    id: "review-field",
    entityId: "review-entity",
    label: "Agreement",
    fileName: "Agreement.docx",
    mimeType: DOCX_MIME_TYPE,
    pdfFileId: null,
    propertyId: "review-property",
    workspaceId: "review-workspace",
  };

  const inspector = () => {
    const { minimized, tabs } = useInspectorTabsStore.getState();
    const tab = tabs.find((candidate) => candidate.id === file.id);
    return { minimized, facet: tab?.type === "pdf" ? tab.facet : undefined };
  };

  test.each([
    { facet: "metadata", minimized: false },
    { facet: "versions", minimized: false },
    { facet: "versions", minimized: true },
    { facet: "playbook", minimized: true },
  ] as const)(
    "first and later proposals preserve $facet and minimized=$minimized until explicitly opened",
    ({ facet, minimized }) => {
      const tabs = useInspectorTabsStore.getState();
      const { entityId } = file;
      try {
        tabs.openFile({ ...file, facet });
        useInspectorTabsStore.setState({ minimized });
        for (const id of ["first", "next"]) {
          queueChatReview({
            entityId,
            items: [stub(id, "pending")],
            barEntityId: entityId,
          });
          expect(inspector()).toEqual({ facet, minimized });
        }
        expect(
          useReviewStore.getState().sessions[entityId]?.map((row) => row.id),
        ).toEqual(["first", "next"]);

        showReviewInspector(entityId);
        expect(inspector()).toEqual({ facet: "playbook", minimized: false });
      } finally {
        useReviewStore.getState().resetSession(entityId);
        useInspectorTabsStore.setState(tabs, true);
      }
    },
  );

  test.each([{ barEntityId: null }, { barEntityId: "another-file" }])(
    "without a matching review bar ($barEntityId), only a queued suggestion reveals review",
    ({ barEntityId }) => {
      const tabs = useInspectorTabsStore.getState();
      const { entityId } = file;
      try {
        tabs.openFile({ ...file, facet: "metadata" });
        useInspectorTabsStore.setState({ minimized: true });
        const before = useInspectorTabsStore.getState();
        queueChatReview({ entityId, items: [], barEntityId });
        expect(useInspectorTabsStore.getState()).toBe(before);
        queueChatReview({
          entityId,
          items: [stub("first", "pending")],
          barEntityId,
        });
        expect(inspector()).toEqual({ facet: "playbook", minimized: false });
      } finally {
        useReviewStore.getState().resetSession(entityId);
        useInspectorTabsStore.setState(tabs, true);
      }
    },
  );
});

describe("a suggestion accepted in another person's draft", () => {
  const entityId = "entity-other-draft";
  const hydrate = (...items: ReviewSuggestion[]) => {
    useReviewStore.getState().hydrateSuggestions(entityId, items);
  };
  const statuses = () =>
    useReviewStore
      .getState()
      .sessions[entityId]?.map(({ id, status }) => [id, status]);

  test("follows each read and leaves local decisions alone", () => {
    hydrate(stub("a", "pending"), stub("b", "pending"));
    useReviewStore.getState().updateSuggestion(entityId, "b", {
      status: "rejected",
    });

    hydrate(stub("a", "accepted-by-other"), stub("b", "accepted-by-other"));
    expect(statuses()).toEqual([
      ["a", "accepted-by-other"],
      ["b", "rejected"],
    ]);

    // Their draft ended without a version.
    hydrate(stub("a", "pending"));
    expect(statuses()).toEqual([
      ["a", "pending"],
      ["b", "rejected"],
    ]);

    // Their draft was published: nothing is pending any more.
    hydrate(stub("a", "accepted-by-other"));
    hydrate();
    expect(statuses()).toEqual([["b", "rejected"]]);
    useReviewStore.getState().resetSession(entityId);
  });

  test("is told apart from an acceptance a version holds", () => {
    const { apply } = openTestDraft({ entityId });
    expect(
      [
        stub("a", "accepted-by-other"),
        stub("a", "accepted", { draftApply: apply(acceptedDirectly("a")) }),
        stub("a", "accepted", { resumedFromDraft: true }),
        stub("a", "accepted"),
        stub("a", "pending"),
      ].map(acceptedInDraftOf),
    ).toEqual(["other", "self", "self", null, null]);
  });
});
