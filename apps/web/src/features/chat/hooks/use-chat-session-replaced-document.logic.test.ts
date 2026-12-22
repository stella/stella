import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import type { InspectorTab } from "@/components/inspector/inspector-tabs-store";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";

import {
  invalidateReplacedDocuments,
  openDocumentEntityId,
} from "./use-chat-session-replaced-document.logic";

const WORKSPACE = "00000000-0000-4000-8000-0000000000a1";
const EDITED = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";

const tabs = [
  {
    type: "pdf",
    id: "field-1",
    entityId: EDITED,
    label: "Contract.docx",
    fileName: "Contract.docx",
    pdfFileId: null,
    workspaceId: WORKSPACE,
  },
] satisfies InspectorTab[];

const staleAfter = async (entityIds: readonly (string | null)[]) => {
  const queryClient = new QueryClient();
  const keys: Record<string, QueryKey> = {
    edited: entitiesKeys.detail(WORKSPACE, EDITED),
    other: entitiesKeys.detail(WORKSPACE, OTHER),
    list: entitiesKeys.folders(WORKSPACE),
  };
  for (const queryKey of Object.values(keys)) {
    queryClient.setQueryData(queryKey, { seeded: true });
  }
  await invalidateReplacedDocuments({
    queryClient,
    workspaceId: WORKSPACE,
    entityIds,
  });
  return Object.entries(keys)
    .filter(
      ([, queryKey]) => queryClient.getQueryState(queryKey)?.isInvalidated,
    )
    .map(([name]) => name);
};

test("an edit of the open document leaves the other documents fresh", async () => {
  const entityId = openDocumentEntityId({ tabs, fieldId: "field-1" });
  expect(entityId).toBe(EDITED);
  expect(await staleAfter([entityId])).toEqual(["edited", "list"]);
});

test("an edit of a document no tab shows refreshes them all", async () => {
  const entityId = openDocumentEntityId({ tabs, fieldId: "field-2" });
  expect(entityId).toBeNull();
  expect(await staleAfter([EDITED, entityId])).toEqual([
    "edited",
    "other",
    "list",
  ]);
});
