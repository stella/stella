import { createContext, use } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { useExternalSyncEffect } from "@stll/ui/effects";

/** The stage's element, once the window has drawn it. */
const StageElement = createContext<HTMLElement | null>(null);
const StageInteractiveSetter = createContext<
  ((interactive: boolean) => void) | null
>(null);

export const SetupStageProvider = StageElement;
export const SetupStageInteractiveProvider = StageInteractiveSetter;

/** Temporarily allows pointer interaction on the stage while `active` is true,
 *  restoring `inert` on deactivation or unmount. */
export const useStageInteractive = (active: boolean) => {
  const setInteractive = use(StageInteractiveSetter);
  useExternalSyncEffect(() => {
    if (!active || setInteractive === null) {
      return undefined;
    }
    setInteractive(true);
    return () => {
      setInteractive(false);
    };
  }, [active, setInteractive]);
};

/** What the screen on view shows on the stage beside it: a picture of the
 *  feature at work. Decorative, so it is out of the accessibility tree. */
export const OnStage = ({ children }: { children: ReactNode }) => {
  const element = use(StageElement);
  return element === null ? null : createPortal(children, element);
};
