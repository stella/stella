/*
 * Search results and old addresses name a setting by the words the page shows
 * for it. Landing on it opens the tab or fold it is behind, scrolls to it and
 * gives it the keyboard's place, whatever parts the page is made of.
 */

/** What can carry a setting's name. A value that reads the same is not it. */
const TITLES = [
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "label",
  "legend",
  "th",
  "dt",
  "button",
  "[role=tab]",
  "[data-slot$=title]",
].join(",");

/** A closed fold that stays in the page (`hiddenUntilFound`). */
const CLOSED_FOLD = "[hidden=until-found]";

const MARK_CLASS =
  "focus:outline-ring focus:outline-2 focus:outline-offset-2 focus:rounded-sm";

/** A page that has not shown the setting by then does not have it. */
const GIVE_UP_MS = 15_000;

const RETRY_MS = 50;

/** A count may stand beside the name in the same heading. */
const reads = (element: HTMLElement, titles: readonly string[]): boolean =>
  // A fold can show a status next to its label inside the same button.
  titles.includes(element.dataset["settingsLabel"] ?? "") ||
  [element, ...element.childNodes].some((part) =>
    titles.includes(part.textContent?.trim() ?? ""),
  );

const findTitle = (content: HTMLElement, titles: readonly string[]) => {
  const found = [...content.querySelectorAll<HTMLElement>(TITLES)].filter(
    (element) => reads(element, titles),
  );
  return (
    found.find((element) => element.checkVisibility()) ??
    found.find((element) => element.closest(CLOSED_FOLD) !== null)
  );
};

/** Opens the fold the element is behind the way the browser's own
 *  find-in-page does. */
const openFold = (element: HTMLElement): "opening" | "open" => {
  const fold = element.closest(CLOSED_FOLD);
  if (fold === null) {
    return "open";
  }
  fold.dispatchEvent(new Event("beforematch"));
  return "opening";
};

/** Air above and below, so it does not land on the edge of the view. */
const ROOM_CLASS = "scroll-my-24";

const mark = (element: HTMLElement, state: "marked" | "plain") => {
  for (const name of MARK_CLASS.split(" ")) {
    element.classList.toggle(name, state === "marked");
  }
};

const takeFocus = (element: HTMLElement) => {
  element.classList.add(ROOM_CLASS);
  element.addEventListener("blur", () => element.classList.remove(ROOM_CLASS), {
    once: true,
  });
  if (!element.matches("button, a, input")) {
    element.tabIndex = -1;
    mark(element, "marked");
    element.addEventListener(
      "blur",
      () => {
        element.removeAttribute("tabindex");
        mark(element, "plain");
      },
      { once: true },
    );
  }
  element.focus({ preventScroll: true });
};

type LandOnSettingOptions = {
  /** The page's column: the setting is looked for nowhere else. */
  content: HTMLElement;
  /** The names the page may show the setting by. */
  titles: readonly string[];
};

/** Lands on the setting once the page shows it, and again if a loading view
 *  gives way to the page. The reader's first move ends it. */
export const landOnSetting = ({ content, titles }: LandOnSettingOptions) => {
  const listeners = new AbortController();
  let landed: HTMLElement | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const look = () => {
    if (landed?.isConnected === true) {
      // Neither what loads above it nor the router, which starts a new page
      // at its top, may take it out of sight.
      landed.scrollIntoView({ block: "nearest" });
      return;
    }
    const element = findTitle(content, titles);
    if (element === undefined) {
      return;
    }
    if (openFold(element) === "opening") {
      // A fold just drawn does not listen yet, so it is asked again.
      clearTimeout(retry);
      retry = setTimeout(look, RETRY_MS);
      return;
    }
    landed = element;
    if (
      element.role === "tab" ||
      element.matches('button[data-settings-label][aria-expanded="false"]')
    ) {
      element.click();
    }
    takeFocus(element);
    element.scrollIntoView({ block: "center" });
  };

  const observer = new MutationObserver(look);
  const stop = () => {
    observer.disconnect();
    listeners.abort();
    clearTimeout(retry);
    clearTimeout(timer);
  };
  const timer = setTimeout(stop, GIVE_UP_MS);
  for (const move of ["keydown", "pointerdown", "wheel", "touchstart"]) {
    document.addEventListener(move, stop, {
      capture: true,
      passive: true,
      signal: listeners.signal,
    });
  }
  // The reader's own scrolling starts with one of the moves above.
  document.addEventListener("scroll", look, {
    capture: true,
    passive: true,
    signal: listeners.signal,
  });
  observer.observe(content, {
    attributeFilter: ["hidden"],
    childList: true,
    characterData: true,
    subtree: true,
  });
  look();
  return stop;
};
