import { useSyncExternalStore } from "react";

/** The members table's `sm:table-cell` as a media query. */
const MEMBER_COLUMNS_QUERY = "(min-width: 40rem)";

const subscribe = (onChange: () => void): (() => void) => {
  const query = window.matchMedia(MEMBER_COLUMNS_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};

/** Whether the members table has room for more than names and roles: on a
 *  phone it leaves the other columns out. */
export const useMemberColumnsShown = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => window.matchMedia(MEMBER_COLUMNS_QUERY).matches,
    () => true,
  );
