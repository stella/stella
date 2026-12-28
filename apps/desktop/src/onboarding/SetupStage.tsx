import { createContext, use } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/** The stage's element, once the window has drawn it. */
const StageElement = createContext<HTMLElement | null>(null);

export const SetupStageProvider = StageElement;

/** What the screen on view shows on the stage beside it: a picture of the
 *  feature at work. Decorative, so it is out of the accessibility tree. */
export const OnStage = ({ children }: { children: ReactNode }) => {
  const element = use(StageElement);
  return element === null ? null : createPortal(children, element);
};
