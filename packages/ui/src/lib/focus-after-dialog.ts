import { lastPlace } from "./last-place";
import { isEditableContextMenuTarget } from "./native-context-menu";

/** An element on the way from the opener up to the page, as it stood. */
type Step = {
  element: Element;
  parent: Element | null;
  /** The parent's children, this one included. */
  siblings: readonly Element[];
  /** The opener itself, or what opened the popup the opener stands in. */
  isOpener: boolean;
};

const CONTROL = ["a[href]", "button", "input", "select", "summary"]
  .concat("[tabindex]")
  .map((control) => `${control}:not([tabindex^="-"], :disabled)`)
  .join(", ");
const BUTTON = "a[href], button, summary";
/** A press on one of these changes something at once. */
const CHOICE =
  'input, select, [role="checkbox"], [role="radio"], [role="switch"]';
const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
const LABELLED =
  ":is([role], ul, ol, table, section, nav, main, aside, form, fieldset):is([aria-label], [aria-labelledby])";
const LIST_ITEM =
  'li, tr, [role="listitem"], [role="row"], [role="option"], [role="treeitem"]';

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
      ? lastPlace(element)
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

/** What can be used in `element`, what changes something at once last. */
const controlsIn = (element: Element) => {
  const controls = [element, ...element.querySelectorAll(CONTROL)].filter(
    (control) =>
      control.matches(CONTROL) &&
      control.closest('[aria-hidden="true"], [aria-disabled="true"]') === null,
  );
  return [
    ...controls.filter((control) => !control.matches(CHOICE)),
    ...controls.filter((control) => control.matches(CHOICE)),
  ];
};

const headingsIn = (element: Element) => [...element.querySelectorAll(HEADING)];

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
  const previous = siblings.slice(0, index).filter(remains).toReversed();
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

/** Where the focus may go while the opener, or its popup's opener, stands. */
function* placesAt(steps: readonly Step[]): Generator<Element> {
  for (const { element, isOpener } of steps) {
    if (isOpener && element.matches(`${CONTROL}, [tabindex]`)) {
      yield element;
      continue;
    }
    // It takes no focus: a disabled button, or a row someone right-clicked.
    const controls = controlsIn(element);
    if (controls.length > 0) {
      yield* controls;
      return;
    }
  }
}

/** Where the focus may go around an item that went. */
function* placesAround({
  neighbours,
  replacements,
}: Surroundings): Generator<Element> {
  for (const replacement of replacements) {
    if (replacement.matches(LABELLED)) {
      yield replacement;
    }
    yield* headingsIn(replacement);
    yield* controlsIn(replacement);
  }
  for (const neighbour of neighbours) {
    yield* controlsIn(neighbour);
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
    yield* headingsIn(element).filter(isAbove).toReversed();
  }
}

/**
 * Where the focus may go, the best place first. Lazily, since the first one
 * that takes the focus ends the search.
 */
function* placesNear(steps: readonly Step[]): Generator<Element> {
  // A popup that fades out is on the page a little longer than it is there.
  const standing = steps.findIndex(
    ({ element }) =>
      element.isConnected && element.closest("[data-closed]") === null,
  );
  const nearest = steps[standing];
  // The topmost element that went is the item, whatever its caller calls it.
  const item = steps[standing - 1];
  if (nearest?.isOpener === true) {
    yield* placesAt(steps.slice(standing));
    yield* placesAbove(steps.slice(standing + 1), nearest, undefined);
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
  const isMadeFocusable =
    !element.matches(CONTROL) && !element.hasAttribute("tabindex");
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

const land = (steps: readonly Step[], focusVisible: boolean) => {
  for (const place of placesNear(steps)) {
    // A field opens the keyboard of a touch screen, and so does a heading in
    // the text of an editor.
    const isField =
      !isOpenerIn(steps, place) && isEditableContextMenuTarget(place);
    if (!isField && takesFocus(place, focusVisible)) {
      return place;
    }
  }
  return null;
};

/**
 * A list often drops the item only after its dialog has gone: on a refetch, or
 * once it has faded out. The focus stands on that item then, so its going is
 * what this waits for. It ends as soon as the focus is anywhere else, or the
 * person presses something.
 */
const keepFocusNear = (
  steps: readonly Step[],
  landed: Element,
  focusVisible: boolean,
) => {
  let place = landed;
  const ended = new AbortController();
  const check = () => {
    if (ended.signal.aborted || document.activeElement === place) {
      return;
    }
    const active = document.activeElement;
    // A menu that closes late gives the focus back to its button itself.
    if (active !== null && isOpenerIn(steps, active)) {
      place = active;
      return;
    }
    if (!isFocusLost()) {
      ended.abort();
      return;
    }
    // A control that is on its way out can lose the focus before it goes.
    if (place.isConnected) {
      return;
    }
    const next = land(steps, focusVisible);
    if (next === null) {
      ended.abort();
      return;
    }
    place = next;
  };
  const observer = new MutationObserver(check);
  observer.observe(document, { childList: true, subtree: true });
  ended.signal.addEventListener("abort", () => observer.disconnect());

  const options = { capture: true, signal: ended.signal };
  document.addEventListener("focusin", () => queueMicrotask(check), options);
  document.addEventListener("pointerdown", () => ended.abort(), options);
  document.addEventListener(
    "keydown",
    () => {
      // Back at the opener, the item may still go.
      if (!place.isConnected || !isOpenerIn(steps, place)) {
        ended.abort();
      }
    },
    options,
  );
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
      // On its way out with the item, it still says where that stood.
      trigger = element ?? trigger;
    },
    /** `ref` of the popup: it is there exactly as long as the dialog is. */
    setPopup: (element: HTMLElement | null) => {
      if (element === null) {
        return undefined;
      }
      if (element !== popup) {
        popup = element;
        hasActed = false;
        const opener = trigger ?? lastPlace();
        steps = opener === null ? [] : stepsFrom(opener);
      }
      return () => {
        // The commit that takes the dialog away may take the item too.
        queueMicrotask(() => {
          if (element.isConnected || popup !== element) {
            return;
          }
          popup = null;
          const active = document.activeElement;
          // A press that was faster than the dialog never left the opener.
          const opener = isOpenerIn(steps, active) ? active : null;
          if (steps.length === 0 || (opener === null && !isFocusLost())) {
            return;
          }
          const place = opener ?? land(steps, focusVisible);
          if (hasActed && place !== null) {
            keepFocusNear(steps, place, focusVisible);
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
