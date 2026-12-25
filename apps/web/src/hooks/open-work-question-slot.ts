import type { ComponentType } from "react";

import { create } from "zustand";

/**
 * Where the root shows the question about open work. Every page starts with
 * the slot; the question itself comes with whatever changes the session.
 */
const useSlot = create<{ Question: ComponentType | null }>(() => ({
  Question: null,
}));

export const fillOpenWorkQuestionSlot = (Question: ComponentType): void => {
  useSlot.setState({ Question });
};

export const useOpenWorkQuestionSlot = () => useSlot();
