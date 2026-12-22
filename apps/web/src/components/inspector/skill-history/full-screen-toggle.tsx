import { useRef } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Maximize2Icon, Minimize2Icon } from "@stll/ui/icons";
import { containedHandler } from "@stll/ui/use-contained-handler";

import Tooltip from "@/components/tooltip";

/** Whether the instructions take the whole page, as the page's address says. */
export type SkillFullScreen = {
  active: boolean;
  enter: () => void;
  leave: () => void;
};

/** Marks the page the instructions fill, whose Escape leaves full screen. */
export const FULL_SCREEN_ROOT = { "data-full-screen-root": "" } as const;

const LAYER = "[role=dialog],[role=alertdialog],[role=menu],[role=listbox]";

/**
 * Whether Escape is free to leave full screen: pressed on the page, with no
 * menu, dialog or suggestion list showing. The editor keeps its closed menus
 * in the page, so only a visible one counts.
 */
const isEscapeFree = (target: EventTarget | null, root: Element | null) =>
  target instanceof Element &&
  root !== null &&
  (target === target.ownerDocument.body || root.contains(target)) &&
  ![...target.ownerDocument.querySelectorAll(LAYER)].some((layer) =>
    layer.checkVisibility(),
  );

const MARKDOWN_TEXT = ".md-editor";

/** The instruction box cancels every Escape, so there it says nothing. */
const isTaken = ({ defaultPrevented, target }: KeyboardEvent) =>
  defaultPrevented &&
  !(target instanceof HTMLElement && target.isContentEditable);

/** The way into full screen and, with the same button or Escape, back. */
export const FullScreenToggle = ({
  fullScreen: { active, enter, leave },
}: {
  fullScreen: SkillFullScreen;
}) => {
  const t = useTranslations();
  const button = useRef<HTMLButtonElement>(null);
  const leaveToButton = useLatestCallback(() => {
    leave();
    button.current?.focus();
  });
  useExternalSyncEffect(() => {
    const page = button.current?.ownerDocument;
    if (!active || !page) {
      return undefined;
    }
    // Read before anything closes on the key, and used once nothing took it.
    // Both listen on the document, where a tooltip stops the key as it hides.
    let free = false;
    const look = (event: KeyboardEvent) => {
      const { key, target, isComposing } = event;
      const root = button.current?.closest("[data-full-screen-root]") ?? null;
      free = key === "Escape" && !isComposing && isEscapeFree(target, root);
      // The Markdown text would drop its cursor on the key and keep the key.
      if (free && target instanceof Element && target.matches(MARKDOWN_TEXT)) {
        event.preventDefault();
        event.stopPropagation();
        leaveToButton();
      }
    };
    const act = (event: KeyboardEvent) => {
      if (free && !isTaken(event)) {
        leaveToButton();
      }
    };
    page.addEventListener("keydown", look, { capture: true });
    page.addEventListener("keydown", act);
    return () => {
      page.removeEventListener("keydown", look, { capture: true });
      page.removeEventListener("keydown", act);
    };
  }, [active, leaveToButton]);
  const label = t(
    active ? "skillHistory.exitFullScreen" : "chat.answerTable.fullscreen",
  );
  return (
    <Tooltip
      content={label}
      render={
        <Button
          aria-label={label}
          // An icon alone: nothing inside opens a layer to contain.
          onClick={containedHandler(null, active ? leaveToButton : enter)}
          ref={button}
          size="icon-xs"
          variant="ghost"
        />
      }
    >
      {active ? (
        <Minimize2Icon className="size-3.5" />
      ) : (
        <Maximize2Icon className="size-3.5" />
      )}
    </Tooltip>
  );
};
