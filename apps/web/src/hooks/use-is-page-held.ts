import { useStore } from "zustand";

import { pageNotices } from "@/lib/account/page-notices";

/**
 * Whether the page notice says that this page is held. Every request of a held
 * page is refused, so a retry beside the notice would only repeat the refusal;
 * the page reads again by itself once its organization is open.
 */
export const useIsPageHeld = (): boolean =>
  useStore(pageNotices, ({ held }) => held !== null);
