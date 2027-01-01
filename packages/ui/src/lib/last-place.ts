/** Everything a popup renders stands in a portal of its own. */
const portalOf = (element: Element) => element.closest("[data-base-ui-portal]");

type Visit = { place: WeakRef<Element>; portal: WeakRef<Element> | null };

/** The last place on the page and in each popup, the latest at the end. */
let visits: Visit[] = [];

const note = ({ target }: Event) => {
  if (
    !(target instanceof Element) ||
    target.matches("[data-base-ui-focus-guard]")
  ) {
    return;
  }
  const portal = portalOf(target);
  visits = visits.filter((visit) => {
    const at = visit.portal?.deref() ?? null;
    return at !== portal && visit.place.deref()?.isConnected === true;
  });
  visits.push({
    place: new WeakRef(target),
    portal: portal === null ? null : new WeakRef(portal),
  });
};

/**
 * Follows where the person is: what they pressed or focused last, on the page
 * and in each open popup. `document.activeElement` does not say it. Safari and
 * the macOS webview focus no pressed button, and an action chosen in a menu
 * leaves the focus on an entry that goes with the menu.
 */
export const followLastPlace = () => {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  document.addEventListener("pointerdown", note, options);
  document.addEventListener("focusin", note, options);
  return () => controller.abort();
};

const lastOutside = (popup: Element | null, among: readonly Visit[]) =>
  among
    .map((visit) => visit.place.deref())
    .findLast(
      (place) => place?.isConnected === true && popup?.contains(place) !== true,
    );

/** The last place still on the page, outside `popup`. */
export const lastPlace = (popup: Element | null): Element | null => {
  const { activeElement, body } = document;
  return (
    lastOutside(popup, visits) ??
    (activeElement === body || popup?.contains(activeElement) === true
      ? null
      : activeElement)
  );
};

/**
 * Where the person was before they came to the popup in `portal`: on what
 * opened it. A popup opened from this one is a later place, never that.
 */
export const placeBefore = (portal: Element): Element | null => {
  const index = visits.findIndex((visit) => visit.portal?.deref() === portal);
  return (
    lastOutside(portal, index === -1 ? visits : visits.slice(0, index)) ?? null
  );
};
