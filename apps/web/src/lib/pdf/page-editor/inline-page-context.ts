import { createContext, type PointerEvent, type ReactNode } from "react";

export type PagePoint = {
  page: number;
  x: number;
  y: number;
  selection: string;
  caret: number | undefined;
};
type InlinePage = {
  activate: (point: PagePoint, event: PointerEvent<HTMLDivElement>) => void;
  overlay: (page: number) => ReactNode;
};
export const InlinePageContext = createContext<InlinePage | null>(null);
