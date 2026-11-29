import type enMessages from "../../public/_locales/en/messages.json";
import { hasDesktopLinkAccess } from "./access";
import { readBrowserController } from "./controller";
import {
  DESKTOP_LINK_STATE,
  type DesktopLinkState,
  readDesktopLinkState,
} from "./desktop-link";
import { desktopLineStatus, type PopupLineStatus } from "./popup-view";
import { BROWSER_DOWNLOAD_NOTICES_STORAGE_KEY } from "./storage-keys";

type MessageKey = keyof typeof enMessages;

const DEFAULT_ACTION_ICONS = {
  16: "icon/16.png",
  32: "icon/32.png",
  48: "icon/48.png",
  128: "icon/128.png",
} as const;

const ACTIVE_ACTION_ICONS = {
  16: "icon/16-active.png",
  32: "icon/32-active.png",
  48: "icon/48-active.png",
  128: "icon/128-active.png",
} as const;

const WARNING_ACTION_ICONS = {
  16: "icon/16-warning.png",
  32: "icon/32-warning.png",
  48: "icon/48-warning.png",
  128: "icon/128-warning.png",
} as const;

type ActionIconInput = {
  hasController: boolean;
  desktopAllowed: boolean;
  desktopState: DesktopLinkState;
};

/** Active whenever a stella web tab or stella desktop is connected. */
export const isExtensionActive = ({
  hasController,
  desktopState,
}: Pick<ActionIconInput, "desktopState" | "hasController">): boolean =>
  hasController || desktopState === DESKTOP_LINK_STATE.connected;

/**
 * The toolbar dot: green while either line works, even if the other was
 * never connected; amber only when nothing works and the desktop app
 * answered with another protocol, which an update fixes; none otherwise.
 */
export const actionIconTone = (
  input: ActionIconInput,
): "active" | "idle" | "warning" => {
  if (isExtensionActive(input)) {
    return "active";
  }
  return input.desktopAllowed &&
    input.desktopState === DESKTOP_LINK_STATE.incompatible
    ? "warning"
    : "idle";
};

const ICONS_BY_TONE = {
  active: ACTIVE_ACTION_ICONS,
  idle: DEFAULT_ACTION_ICONS,
  warning: WARNING_ACTION_ICONS,
} as const;

const lineWord = (status: PopupLineStatus): MessageKey =>
  status.type === "connect" ? "lineConnect" : status.messageKey;

/**
 * The toolbar tooltip: each line with the word the popup shows for it, so
 * hovering tells which of the two is connected.
 */
export const actionTitleParts = ({
  hasController,
  desktopAllowed,
  desktopState,
}: ActionIconInput): readonly (readonly [MessageKey, MessageKey])[] => [
  ["lineWebsite", hasController ? "statusConnected" : "lineConnect"],
  [
    "lineDesktop",
    lineWord(
      desktopLineStatus({ allowed: desktopAllowed, state: desktopState }),
    ),
  ],
];

/** Updates the toolbar icon's dot and tooltip to the current connections. */
export const syncActionIcon = async (): Promise<void> => {
  const [controller, desktopState, desktopAllowed, notices] = await Promise.all(
    [
      readBrowserController(),
      readDesktopLinkState(),
      hasDesktopLinkAccess(),
      chrome.storage.session.get(BROWSER_DOWNLOAD_NOTICES_STORAGE_KEY),
    ],
  );
  const input = {
    desktopAllowed,
    desktopState,
    hasController: controller !== null,
  };
  await chrome.action.setIcon({ path: ICONS_BY_TONE[actionIconTone(input)] });
  // A pending download notice owns the tooltip until the popup shows it.
  if (BROWSER_DOWNLOAD_NOTICES_STORAGE_KEY in notices) {
    return;
  }
  const lines = actionTitleParts(input).map(
    ([line, word]) =>
      `${chrome.i18n.getMessage(line)} · ${chrome.i18n.getMessage(word)}`,
  );
  await chrome.action.setTitle({
    title: [chrome.i18n.getMessage("extensionName"), ...lines].join("\n"),
  });
};
