import { create } from "zustand";

import { createInspectorCommandSlice } from "@/components/inspector/inspector-command-slice";
import type { InspectorCommandStore } from "@/components/inspector/inspector-store-types";

export const useInspectorCommandStore = create<InspectorCommandStore>()((set) =>
  createInspectorCommandSlice(set),
);
