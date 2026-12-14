import { panic } from "better-result";

import type { DesktopAccountSnapshot } from "../shared/rpc";

export type DesktopAccountState =
  DesktopAccountSnapshot | { status: "loading" } | { status: "unavailable" };

/** The host a person recognises ("my.stll.app"), not the full origin. */
export const serverHost = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/**
 * The status each account state shows, one word with its dot: the single
 * source for General, the Settings sidebar and the read-only sidebars.
 */
export const ACCOUNT_STATUS = {
  connected: { status: "linked", statusKey: "accountLinked" },
  disconnected: { status: "not-linked", statusKey: "notConnected" },
  expired: { status: "attention", statusKey: "connectionExpired" },
  loading: { status: "loading", statusKey: "notAvailableYet" },
  reconnectRequired: { status: "attention", statusKey: "reconnectNeeded" },
  unavailable: { status: "unavailable", statusKey: "notAvailableYet" },
} as const satisfies Record<
  DesktopAccountState["status"],
  { status: string; statusKey: string }
>;

/**
 * One presentation per account state, so the settings card always shows
 * which server it talks to, what is wrong, and the single action that fixes
 * it.
 */
export const accountPresentation = (state: DesktopAccountState) => {
  switch (state.status) {
    case "connected":
      return {
        actionKey: "disconnect",
        actionVariant: "ghost",
        descriptionKey: null,
        host: serverHost(state.server),
        ...ACCOUNT_STATUS.connected,
      } as const;
    case "expired":
      return {
        actionKey: "reconnect",
        actionVariant: "default",
        descriptionKey: "reconnectHostDescription",
        host: serverHost(state.server),
        ...ACCOUNT_STATUS.expired,
      } as const;
    case "reconnectRequired":
      return {
        actionKey: "reconnect",
        actionVariant: "default",
        descriptionKey: "reconnectHostDescription",
        host: serverHost(state.server),
        ...ACCOUNT_STATUS.reconnectRequired,
      } as const;
    case "disconnected":
      return {
        actionKey: "connectToHost",
        actionVariant: "default",
        descriptionKey: "connectToHostDescription",
        host: serverHost(state.server),
        ...ACCOUNT_STATUS.disconnected,
      } as const;
    case "loading":
      return {
        actionKey: "connectToStella",
        actionVariant: "outline",
        descriptionKey: null,
        host: null,
        ...ACCOUNT_STATUS.loading,
      } as const;
    case "unavailable":
      return {
        actionKey: "tryAgain",
        actionVariant: "outline",
        descriptionKey: "errorReadAccount",
        host: null,
        ...ACCOUNT_STATUS.unavailable,
      } as const;
    default:
      state satisfies never;
      return panic("Unknown desktop account state");
  }
};

type AccountStatus =
  (typeof ACCOUNT_STATUS)[keyof typeof ACCOUNT_STATUS]["status"];

/** The status dot's tone; null while the account is still being read, when
 *  there is nothing to say yet. */
export const accountStatusTone = (status: AccountStatus) => {
  switch (status) {
    case "linked":
      return "success";
    case "attention":
      return "warning";
    case "not-linked":
    case "unavailable":
      return "neutral";
    case "loading":
      return null;
    default:
      status satisfies never;
      return panic("Unknown desktop account status");
  }
};

/**
 * The account picture the native side sends: a base64 raster `data:` URL,
 * the only image source the webview's policy allows besides its own files.
 * Anything else shows the initials.
 */
const ACCOUNT_AVATAR_DATA_URL =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z\d+/]+={0,2}$/u;

export const accountAvatar = (avatar: string | null) =>
  avatar !== null && ACCOUNT_AVATAR_DATA_URL.test(avatar) ? avatar : null;

/** Who the window shows as linked: the name (or the email when there is no
 *  name), the picture, and the account's presentation. */
export const accountDisplay = (state: DesktopAccountState) => {
  const presentation = accountPresentation(state);
  if (state.status !== "connected") {
    return {
      avatar: null,
      email: null,
      name: null,
      presentation,
    };
  }
  const { account } = state;
  return {
    avatar: accountAvatar(state.avatar),
    email: account.email,
    name: account.name?.trim() || account.email,
    presentation,
  };
};
