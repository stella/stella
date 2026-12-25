import { useOpenWorkQuestionSlot } from "@/hooks/open-work-question-slot";

/** The place of the question about open work in every page. */
export const OpenWorkQuestionHost = () => {
  const slot = useOpenWorkQuestionSlot();
  return slot.Question === null ? null : <slot.Question />;
};
