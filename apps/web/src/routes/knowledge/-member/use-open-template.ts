import { useState } from "react";

import { memberKnowledgeSource } from "@/features/knowledge/member/member-knowledge";

type OpenTemplateState = "loading" | "error" | "ready";

/**
 * The template the Studio edits. The Studio starts from the document this read
 * names, so it waits for the refresh of an answer a save made stale. Once open
 * it stays open: a later refresh, or one that fails, must not take the unsaved
 * edits with it.
 */
export const useOpenTemplate = (organizationId: string, templateId: string) => {
  const { data, isLoading, isFetching, isStale, isError, error, refetch } =
    memberKnowledgeSource.useTemplateDetail(organizationId, templateId);
  const detail =
    data && !(data instanceof Response) && "download" in data ? data : null;

  const [openedId, setOpenedId] = useState<string | null>(null);
  const settled = detail !== null && !isError && !(isStale && isFetching);
  const nextOpenedId = settled ? templateId : openedId;
  if (openedId !== nextOpenedId) {
    setOpenedId(nextOpenedId);
  }

  const resolveState = (): OpenTemplateState => {
    if (detail !== null && nextOpenedId === templateId) {
      return "ready";
    }
    return isLoading || isFetching ? "loading" : "error";
  };

  return { detail, error, refetch, state: resolveState() };
};
