import { createStore } from "zustand/vanilla";

type Action = { label: string; onClick: () => void };
export type PageNotice = {
  compact?: boolean;
  title: string;
  description: string | undefined;
  action?: (Action & { alternative?: Action }) | undefined;
};

type Notices = {
  heldBusy: boolean;
  expired: PageNotice | null;
  held: PageNotice | null;
  sso: PageNotice | null;
  twoFactor: PageNotice | null;
};

// A blocked session takes precedence over a held page. Once the session
// returns, the page still has to check which organization is open.
export const pageNotices = createStore<Notices>(() => ({
  heldBusy: false,
  expired: null,
  held: null,
  sso: null,
  twoFactor: null,
}));
