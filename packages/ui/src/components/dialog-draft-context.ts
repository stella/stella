import { createContext } from "react";

export const DialogDraftContext = createContext<(() => () => void) | undefined>(
  undefined,
);
