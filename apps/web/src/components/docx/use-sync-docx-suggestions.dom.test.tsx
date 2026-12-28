import type { PropsWithChildren } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";

import type { FolioAIEditOperation } from "@stll/folio-core/ai-edits";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { ReviewSuggestionStatus } from "@/components/ai-suggestions/review-store";
import { toSafeId } from "@/lib/safe-id";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createFolioAIEditSnapshot } = await import("@stll/folio-core/ai-edits");
const { schema } = await import("@stll/folio-core/prosemirror");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const { docxSuggestionsOptions } =
  await import("@/lib/workspaces/queries/docx-suggestions");
const { useSyncDocxSuggestions } = await import("./use-sync-docx-suggestions");

const target = { workspaceId: "matter", entityId: "document" };

afterEach(() => {
  cleanup();
  useReviewStore.getState().resetSession(target.entityId);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a draft shows on the suggestion until it ends or is published", async () => {
  const options = docxSuggestionsOptions(target);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const listed = (draftHolder: "self" | "other" | null) => ({
    items: [
      {
        id: toSafeId<"docxSuggestion">("suggestion"),
        opPayload: {
          type: "replaceInBlock",
          id: "operation",
          blockId: "B1",
          find: "ten",
          replace: "twenty",
        },
        comment: null,
        severity: "medium" as const,
        area: "Term",
        status: "pending" as const,
        appliedMode: null,
        draftHolder,
        createdAt: new Date("2026-09-15T11:30:00.123Z"),
        origin: "chat" as const,
      },
    ],
  });
  const expectStatuses = async (
    list: { items: ReturnType<typeof listed>["items"] },
    expected: ReviewSuggestionStatus[],
  ) => {
    await act(async () => {
      client.setQueryData(options.queryKey, list);
    });
    await waitFor(() =>
      expect(
        useReviewStore
          .getState()
          .sessions[target.entityId]?.map(({ status }) => status),
      ).toEqual(expected),
    );
  };
  const snapshot = createFolioAIEditSnapshot(
    schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "B1" }, [schema.text("ten days")]),
    ]),
  );
  const editorRef = { current: { createAIEditSnapshot: () => snapshot } };

  client.setQueryData(options.queryKey, listed(null));
  renderHook(() => useSyncDocxSuggestions({ ...target, editorRef }), {
    wrapper: ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  await expectStatuses(listed(null), ["pending"]);
  await expectStatuses(listed("other"), ["accepted-by-other"]);
  await expectStatuses(listed(null), ["pending"]);
  // Saved by the reader in another tab, then taken out of that draft again.
  await expectStatuses(listed("self"), ["accepted"]);
  await expectStatuses(listed(null), ["pending"]);
  await expectStatuses(listed("other"), ["accepted-by-other"]);
  // Published: the last open suggestion is decided, so the list is empty.
  await expectStatuses({ items: [] }, []);
  client.clear();
});

test("a held change stays on its card although its paragraph is gone", async () => {
  const options = docxSuggestionsOptions(target);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const proposed = (
    id: string,
    draftHolder: "self" | "other" | null,
    opPayload: FolioAIEditOperation,
  ) => ({
    id: toSafeId<"docxSuggestion">(id),
    opPayload,
    comment: null,
    severity: "medium" as const,
    area: "Term",
    status: "pending" as const,
    appliedMode: null,
    draftHolder,
    createdAt: new Date("2026-09-15T11:30:00.123Z"),
    origin: "chat" as const,
  });
  const removal = {
    type: "deleteBlock",
    id: "operation",
    blockId: "B1",
  } as const;
  client.setQueryData(options.queryKey, {
    items: [
      proposed("mine", "self", removal),
      proposed("theirs", "other", removal),
      proposed("mine-replaced", "self", {
        type: "replaceInBlock",
        id: "operation",
        blockId: "B1",
        find: "ten",
        replace: "twenty",
      }),
      // Nobody has applied this one, and it can no longer be.
      proposed("open", null, removal),
    ],
  });
  // The document a resumed draft opens with, which has the change already.
  const snapshot = createFolioAIEditSnapshot(
    schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "B2" }, [schema.text("Notices")]),
    ]),
  );
  const editorRef = { current: { createAIEditSnapshot: () => snapshot } };
  renderHook(() => useSyncDocxSuggestions({ ...target, editorRef }), {
    wrapper: ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() =>
    expect(
      useReviewStore
        .getState()
        .sessions[target.entityId]?.map(({ id, preview, status }) => ({
          id,
          preview,
          status,
        })),
    ).toEqual([
      {
        id: "mine",
        status: "accepted",
        preview: { type: "unverified", before: "", after: "" },
      },
      {
        id: "theirs",
        status: "accepted-by-other",
        preview: { type: "unverified", before: "", after: "" },
      },
      {
        id: "mine-replaced",
        status: "accepted",
        preview: { type: "unverified", before: "ten", after: "twenty" },
      },
    ]),
  );
  client.clear();
});
