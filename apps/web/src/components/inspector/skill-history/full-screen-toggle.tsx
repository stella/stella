import { useRef } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Maximize2Icon, Minimize2Icon } from "@stll/ui/icons";
import { containedHandler } from "@stll/ui/use-contained-handler";

import Tooltip from "@/components/tooltip";

import "./full-screen.css";

/** Whether the instructions take the whole page, as the page's address says. */
export type SkillFullScreen = {
  active: boolean;
  enter: () => void;
  leave: () => void;
};

/** Marks what a filled page consists of, where Escape leaves full screen. */
export const FULL_SCREEN_ROOT = { "data-full-screen-root": "" } as const;

/** The page itself: while it is filled, the rails beside it stand aside. */
export const fullScreenPage = (isFilled: boolean) =>
  ({ "data-full-screen-root": isFilled ? "filled" : "" }) as const;

/** A notice is a dialog by role, yet it only stands beside the page. The bar
 *  over a selection closes on the key first. */
const LAYER =
  ":is([role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-slot=selection-toolbar]):not([data-slot^=toast-viewport] *)";

/**
 * Whether Escape is free to leave full screen: pressed on the page, with no
 * menu, dialog or suggestion list showing. The editor keeps its closed menus
 * in the page, so only a visible one counts.
 */
const isEscapeFree = (target: EventTarget | null) =>
  target instanceof Element &&
  (target === target.ownerDocument.body ||
    target.closest("[data-full-screen-root]") !== null) &&
  ![...target.ownerDocument.querySelectorAll(LAYER)].some((layer) =>
    layer.checkVisibility(),
  );

const MARKDOWN_TEXT = ".md-editor";

/** The instruction box cancels every Escape, so there it says nothing. */
const isTaken = ({ defaultPrevented, target }: KeyboardEvent) =>
  defaultPrevented &&
  !(target instanceof HTMLElement && target.isContentEditable);

type ToggleName = "collapse" | "expand";

/** Hands the focus to the button that comes to stand in place of the other. */
export const useFocusHandoff = () => {
  const next = useRef<ToggleName | null>(null);
  const offer = useLatestCallback((name: ToggleName) => {
    next.current = name;
  });
  const claim = useLatestCallback((name: ToggleName) => {
    if (next.current !== name) {
      return false;
    }
    next.current = null;
    return true;
  });
  return { claim, offer };
};

type FullScreenToggleProps = {
  /** Shared by the page's two toggles, of which one shows at a time. */
  focus: ReturnType<typeof useFocusHandoff>;
  fullScreen: SkillFullScreen;
};

/**
 * The way into full screen, in the header of the file it fills the page with,
 * and the way back, by the button in the page's header or Escape.
 */
export const FullScreenToggle = ({
  focus,
  fullScreen: { active, enter, leave },
}: FullScreenToggleProps) => {
  const t = useTranslations();
  const button = useRef<HTMLButtonElement>(null);
  const place = useLatestCallback((node: HTMLButtonElement | null) => {
    button.current = node;
    if (node !== null && focus.claim(active ? "collapse" : "expand")) {
      node.focus();
    }
  });
  const leaveToButton = useLatestCallback(() => {
    focus.offer("expand");
    leave();
  });
  const enterFromButton = () => {
    focus.offer("collapse");
    enter();
  };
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
      free = key === "Escape" && !isComposing && isEscapeFree(target);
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
          onClick={containedHandler(
            null,
            active ? leaveToButton : enterFromButton,
          )}
          ref={place}
          // On the way back it stands among the small buttons of the header.
          size={active ? "icon-sm" : "icon-xs"}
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
