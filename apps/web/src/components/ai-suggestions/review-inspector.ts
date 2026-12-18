import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

import { type ReviewSuggestion, useReviewStore } from "./review-store";

export const showReviewInspector = (entityId: string) => {
  const tabs = useInspectorTabsStore.getState();
  const tab = tabs.tabs.find(
    (candidate) => candidate.type === "pdf" && candidate.entityId === entityId,
  );
  if (tab) {
    tabs.setFileFacet(tab.id, "playbook", { pulse: true });
  }
};

type ChatReviewBatch = {
  entityId: string;
  items: ReviewSuggestion[];
  barEntityId: string | null;
};

export const queueChatReview = ({
  entityId,
  items,
  barEntityId,
}: ChatReviewBatch) => {
  if (items.length === 0) {
    return;
  }
  useReviewStore.getState().appendSuggestions(entityId, items);
  if (barEntityId !== entityId) {
    showReviewInspector(entityId);
  }
};
