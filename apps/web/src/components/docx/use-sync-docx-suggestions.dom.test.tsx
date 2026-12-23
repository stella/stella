import type { PropsWithChildren } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { toSafeId } from "@/lib/safe-id";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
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

test("another person's draft shows on the suggestion until it ends or is published", () => {
  const options = docxSuggestionsOptions(target);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const listed = (draftHolder: "other" | null) => ({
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
  const read = (list: { items: ReturnType<typeof listed>["items"] }) => {
    act(() => {
      client.setQueryData(options.queryKey, list);
    });
    return useReviewStore
      .getState()
      .sessions[target.entityId]?.map(({ status }) => status);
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

  expect(read(listed(null))).toEqual(["pending"]);
  expect(read(listed("other"))).toEqual(["accepted-by-other"]);
  expect(read(listed(null))).toEqual(["pending"]);
  expect(read(listed("other"))).toEqual(["accepted-by-other"]);
  // Published: the last open suggestion is decided, so the list is empty.
  expect(read({ items: [] })).toEqual([]);
  client.clear();
});
