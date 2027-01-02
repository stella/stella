import { lastPlaces } from "./last-place";

/** An element on the way from the opener up to the page, as it stood. */
type Step = {
  element: Element;
  parent: Element | null;
  /** The parent's children, this one included. */
  siblings: readonly Element[];
  /** The opener itself, or what opened the popup the opener stands in. */
  isOpener: boolean;
};

const BUTTON = "a[href], button, summary";
const FOCUSABLE = `${BUTTON}, input, select, textarea, [contenteditable], [tabindex]`;
/**
 * The controls the focus may be put on: a link, and a button that says it opens
 * or shows something. The next Enter or Space may come at once, and any other
 * button, checkbox or select might change an item nobody asked about.
 */
const OPENS = `:is(a[href], summary, button[aria-haspopup], button[aria-expanded]):not(${[
  '[role="checkbox"]',
  '[role="combobox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[aria-disabled="true"]',
  '[tabindex^="-"]',
  ":disabled",
].join(", ")})`;
/** Answers to keys that come from anything in it. */
const WIDGET =
  '[role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="treeitem"]';
const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
const LABELLED =
  ':is(:is(ul, ol, table, section, nav, main, aside, form, fieldset):not([role]), [role="group"], [role="list"], [role="region"], [role="tabpanel"], [role="dialog"]):is([aria-label], [aria-labelledby])';
const LIST_ITEM =
  'li, tr, [role="listitem"], [role="row"], [role="option"], [role="treeitem"]';

const lastOutside = (
  popup: Element | null,
  places: readonly WeakRef<Element>[],
) =>
  places
    .map((place) => place.deref())
    .findLast(
      (place) => place?.isConnected === true && popup?.contains(place) !== true,
    );

/** The last place still on the page, outside `popup`. */
const lastPlace = (popup: Element | null): Element | null => {
  const { activeElement, body } = document;
  return (
    lastOutside(popup, [...lastPlaces.values()]) ??
    (activeElement === body || popup?.contains(activeElement) === true
      ? null
      : activeElement)
  );
};

/**
 * Where the person was before they came to the popup in `portal`: on what
 * opened it. A popup opened from this one is a later place, never that.
 */
const placeBefore = (portal: Element): Element | null => {
  const index = [...lastPlaces.keys()].indexOf(portal);
  const places = [...lastPlaces.values()];
  return (
    lastOutside(portal, index === -1 ? places : places.slice(0, index)) ?? null
  );
};

/** A press lands on the icon of a button as often as on the button. */
const pressedControl = (place: Element) =>
  place.closest(`${BUTTON}, [role="button"]`) ?? place;

/** `element` as it stands among its siblings now. */
const stepAt = (element: Element, isOpener: boolean): Step => ({
  element,
  parent: element.parentElement,
  siblings: [...(element.parentElement?.children ?? [])],
  isOpener,
});

const stepsFrom = (place: Element): Step[] => {
  const steps: Step[] = [];
  const seen = new Set<Element>();
  let element: Element | null = pressedControl(place);
  let isOpener = true;
  while (element !== null && element !== document.body && !seen.has(element)) {
    seen.add(element);
    steps.push(stepAt(element, isOpener));
    const before: Element | null = element.matches("[data-base-ui-portal]")
      ? placeBefore(element)
      : null;
    isOpener = before !== null;
    element = before === null ? element.parentElement : pressedControl(before);
  }
  return steps;
};

const isBefore = (element: Element, other: Element) => {
  const position = element.compareDocumentPosition(other);
  return (
    position === Node.DOCUMENT_POSITION_FOLLOWING ||
    position ===
      Node.DOCUMENT_POSITION_FOLLOWING + Node.DOCUMENT_POSITION_CONTAINED_BY
  );
};

const slotOf = (element: Element) =>
  element instanceof HTMLElement ? element.dataset["slot"] : undefined;

/**
 * Two items of one list, or two buttons of one row. Plain boxes are items only
 * when they look the same.
 */
const isAlike = (element: Element, other: Element) =>
  (element.matches(BUTTON) && other.matches(BUTTON)) ||
  (element.tagName === other.tagName &&
    element.getAttribute("role") === other.getAttribute("role") &&
    slotOf(element) === slotOf(other) &&
    (element.matches(LIST_ITEM) ||
      slotOf(element) !== undefined ||
      element.className === other.className));

const opensIn = (element: Element) =>
  [element, ...element.querySelectorAll(OPENS)].filter((control) =>
    control.matches(OPENS),
  );

const isHeading = (element: Element) =>
  element.matches(HEADING) && element.closest(WIDGET) === null;

const headingsIn = (element: Element) =>
  [...element.querySelectorAll(HEADING)].filter(isHeading);

/** The item itself, unless it answers to keys or takes text. */
const isPlainItem = (element: Element) =>
  !element.matches(FOCUSABLE) && element.closest(WIDGET) === null;

type Surroundings = {
  /** What came in its place, such as the view shown without the item. */
  replacements: Element[];
  /** The next items of the same list, then the previous ones. */
  neighbours: Element[];
  /** What follows it now; a heading above this is its own. */
  following: Element | undefined;
};

const surroundingsOf = ({ element, parent, siblings }: Step): Surroundings => {
  const index = siblings.indexOf(element);
  const remains = (sibling: Element) => sibling.parentElement === parent;
  const next = siblings.slice(index + 1).filter(remains);
  const previous = siblings.slice(0, index).filter(remains).reverse();
  const known = new Set(siblings);
  const before = previous.at(0);
  const after = next.at(0);
  const replacements = [...(parent?.children ?? [])].filter(
    (child) =>
      !known.has(child) &&
      (before === undefined || isBefore(before, child)) &&
      (after === undefined || isBefore(child, after)),
  );
  return {
    replacements,
    neighbours: [...next, ...previous].filter((sibling) =>
      isAlike(sibling, element),
    ),
    following: replacements.at(0) ?? after,
  };
};

/** Where the focus may go around an item that went. */
function* placesAround({
  neighbours,
  replacements,
}: Surroundings): Generator<Element> {
  for (const replacement of replacements) {
    if (replacement.matches(LABELLED) || isHeading(replacement)) {
      yield replacement;
    }
    yield* headingsIn(replacement);
    yield* opensIn(replacement);
  }
  for (const neighbour of neighbours) {
    yield* opensIn(neighbour);
    if (isPlainItem(neighbour)) {
      yield neighbour;
    }
  }
}

/** The labelled containers and headings over a place, the nearest first. */
function* placesAbove(
  steps: readonly Step[],
  { element: below, parent }: Step,
  following: Element | undefined,
): Generator<Element> {
  const isAbove = (heading: Element) => {
    if (below.isConnected) {
      return isBefore(heading, below);
    }
    if (parent?.contains(heading) === true) {
      return following === undefined || isBefore(heading, following);
    }
    return parent !== null && isBefore(heading, parent);
  };
  for (const { element, isOpener } of steps) {
    if (isOpener || element.matches(LABELLED)) {
      yield element;
    }
    yield* headingsIn(element).filter(isAbove).reverse();
  }
}

/** Where the nearest step that is still there stands among `steps`. */
const standingIn = (steps: readonly Step[]) =>
  steps.findIndex(
    ({ element }) =>
      // A popup that fades out is on the page a little longer than it is there.
      element.isConnected && element.closest("[data-closed]") === null,
  );

/**
 * Where the focus may go, the best place first. Lazily, since the first one
 * that takes the focus ends the search.
 */
function* placesNear(steps: readonly Step[]): Generator<Element> {
  const standing = standingIn(steps);
  const nearest = steps[standing];
  // The topmost element that went is the item, whatever its caller calls it.
  const item = steps[standing - 1];
  if (nearest?.isOpener === true) {
    yield* placesAbove(steps.slice(standing), nearest, undefined);
  } else if (nearest !== undefined && item !== undefined) {
    const surroundings = surroundingsOf(item);
    yield* placesAround(surroundings);
    yield* placesAbove(steps.slice(standing), item, surroundings.following);
  }
  for (const main of document.querySelectorAll('main, [role="main"]')) {
    yield* headingsIn(main);
    yield main;
  }
}

const isOpenerIn = (steps: readonly Step[], place: Element | null) =>
  steps.some(({ element, isOpener }) => isOpener && element === place);

const isFocusLost = () =>
  document.activeElement === null || document.activeElement === document.body;

/** Whether `element` has the focus now; the browser knows what can take it. */
const takesFocus = (element: Element, focusVisible: boolean): boolean => {
  if (!(element instanceof HTMLElement)) {
    return false;
  }
  const isMadeFocusable = !element.matches(FOCUSABLE);
  if (isMadeFocusable) {
    element.setAttribute("tabindex", "-1");
  }
  element.focus({
    preventScroll: true,
    // Left to the browser unless the person came here by key.
    ...(focusVisible ? { focusVisible } : {}),
  });
  const isFocused = document.activeElement === element;
  if (!isMadeFocusable) {
    return isFocused;
  }
  if (!isFocused) {
    element.removeAttribute("tabindex");
    return false;
  }
  const restore = () => {
    // Leaving the window blurs it too, and it keeps the focus then.
    if (document.activeElement !== element) {
      element.removeAttribute("tabindex");
      element.removeEventListener("blur", restore);
    }
  };
  element.addEventListener("blur", restore);
  return true;
};

/**
 * Whether a place other than the opener may take the focus. What is hidden from
 * a screen reader says nothing there, and a heading in the text of an editor
 * would open the keyboard of a touch screen.
 */
const mayTakeFocus = (place: Element) =>
  place.closest('[aria-hidden="true"]') === null &&
  !(place instanceof HTMLElement && place.isContentEditable);

const land = (steps: readonly Step[], focusVisible: boolean) => {
  for (const place of placesNear(steps)) {
    if (
      (isOpenerIn(steps, place) || mayTakeFocus(place)) &&
      takesFocus(place, focusVisible)
    ) {
      return;
    }
  }
};

/**
 * A list often drops the item only after its dialog has gone: on a refetch, or
 * once it has faded out. The focus stands on the opener then, and this waits
 * for it to go, once. It needs no time limit: the first press or move of the
 * focus ends it, and until then only changes right above the opener wake it.
 */
const moveOnceOpenerGoes = (
  steps: readonly Step[],
  opener: Element,
  focusVisible: boolean,
) => {
  let place = opener;
  const ended = new AbortController();
  const check = () => {
    const active = document.activeElement;
    if (ended.signal.aborted || active === place) {
      return;
    }
    // A menu that closes late gives the focus back to its button itself.
    if (active !== null && isOpenerIn(steps, active)) {
      place = active;
      watch();
      return;
    }
    // A control that is on its way out can lose the focus before it goes.
    if (isFocusLost() && place.isConnected) {
      return;
    }
    ended.abort();
    if (isFocusLost()) {
      land(steps, focusVisible);
    }
  };
  const observer = new MutationObserver(check);
  const watch = () => {
    observer.disconnect();
    for (let node = place.parentNode; node !== null; node = node.parentNode) {
      observer.observe(node, { childList: true });
    }
  };
  watch();
  ended.signal.addEventListener("abort", () => observer.disconnect());

  const options = { capture: true, signal: ended.signal };
  document.addEventListener(
    "focusin",
    ({ target }) => {
      if (target instanceof Element && isOpenerIn(steps, target)) {
        queueMicrotask(check);
        return;
      }
      // What took the focus may be gone by the time a later check looks.
      ended.abort();
    },
    options,
  );
  document.addEventListener("pointerdown", () => ended.abort(), options);
  // Back and Forward leave the page without a press on it.
  window.addEventListener("popstate", () => ended.abort(), options);
};

/**
 * Where the focus goes once a dialog that may delete its own opener is gone:
 * back to the opener, or near to where it stood. One per dialog.
 */
export const createFocusAfterDialog = () => {
  let popup: HTMLElement | null = null;
  let trigger: Element | null = null;
  let steps: Step[] = [];
  let hasActed = false;
  let focusVisible = false;

  const isElsewhere = () =>
    !isFocusLost() && popup?.contains(document.activeElement) !== true;

  return {
    /** `ref` of the dialog's own trigger, if it has one. */
    setTrigger: (element: Element | null) => {
      trigger = element;
    },
    /**
     * Call it once each time the dialog opens, while its opener still stands:
     * `named` by the caller, else the dialog's own trigger, else the last place.
     */
    open: (named: Element | null) => {
      hasActed = false;
      focusVisible = false;
      const opener = named ?? trigger ?? lastPlace(popup);
      steps = opener === null ? [] : stepsFrom(opener);
    },
    /** `ref` of the popup: it is there exactly as long as the dialog is. */
    setPopup: (element: HTMLElement | null) => {
      if (element === null) {
        return undefined;
      }
      popup = element;
      return () => {
        // The commit that takes the dialog away may take the item too.
        queueMicrotask(() => {
          if (element.isConnected || popup !== element) {
            return;
          }
          popup = null;
          const left = steps;
          steps = [];
          // A press that was faster than the dialog never left the opener.
          if (left.length > 0 && isFocusLost()) {
            land(left, focusVisible);
          }
          const active = document.activeElement;
          if (hasActed && active !== null && isOpenerIn(left, active)) {
            moveOnceOpenerGoes(left, active, focusVisible);
          }
        });
      };
    },
    /** Call it as an action starts: the page may have changed since opening. */
    remember: () => {
      hasActed = true;
      focusVisible = document.activeElement?.matches(":focus-visible") === true;
      steps = steps.map((step) =>
        step.element.isConnected ? stepAt(step.element, step.isOpener) : step,
      );
    },
    /** The library returns the focus only where no opener is known. */
    finalFocus: () => steps.length === 0 && !isElsewhere(),
  };
};
