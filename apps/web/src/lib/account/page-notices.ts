import { createStore } from "zustand/vanilla";

export type PageNoticeAction = {
  label: string;
  /** The part of the label that may be long; only this part is cut. */
  name?: string;
  onClick: () => void;
};
export type PageNotice = {
  compact?: boolean;
  title: string;
  description: string | undefined;
  action?: (PageNoticeAction & { alternative?: PageNoticeAction }) | undefined;
};

type Notices = {
  heldBusy: boolean;
  expired: PageNotice | null;
  held: PageNotice | null;
  sso: PageNotice | null;
  twoFactor: PageNotice | null;
  /** A step to another page that still waits for its check. */
  step: PageNotice | null;
};

// A blocked session takes precedence over a held page. Once the session
// returns, the page still has to check which organization is open.
export const pageNotices = createStore<Notices>(() => ({
  heldBusy: false,
  expired: null,
  held: null,
  sso: null,
  twoFactor: null,
  step: null,
}));
