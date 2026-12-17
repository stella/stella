import { Result } from "better-result";

import { hasAllSiteAccess, hasDesktopLinkAccess } from "./access";
import { readBrowserController } from "./controller";
import { type DesktopLinkState, readDesktopLinkState } from "./desktop-link";
import { downloadNoticeMessage, readDownloadNotices } from "./download-guard";
import {
  activeTabKind,
  desktopLineStatus,
  type PopupActiveTab,
  type PopupController,
  type PopupLineStatus,
  type PopupMessageKey,
  popupView,
  websiteLineStatus,
} from "./popup-view";
import { STELLA_ORIGIN_QUERY } from "./trusted-origin";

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

const ICONS_BY_TONE = {
  active: ACTIVE_ACTION_ICONS,
  idle: DEFAULT_ACTION_ICONS,
  warning: WARNING_ACTION_ICONS,
} as const;

const lineWord = (status: PopupLineStatus): PopupMessageKey =>
  status.type === "connect" ? "lineConnect" : status.messageKey;

type ActionIconInput = {
  activeTab: PopupActiveTab;
  controller: PopupController | null;
  granted: boolean;
  desktopAllowed: boolean;
  desktopState: DesktopLinkState;
};

/** In stella the dot answers whether this website can use the extension.
 * Elsewhere either connection can control the browser. */
export const actionIndicator = (input: ActionIconInput) => {
  const view = popupView(input);
  const desktop = desktopLineStatus({
    allowed: input.desktopAllowed,
    state: input.desktopState,
  });
  const lines = [
    ["lineWebsite", lineWord(websiteLineStatus(view))],
    ["lineDesktop", lineWord(desktop)],
  ] as const;
  if (view.website.type === "connected") {
    return { lines, tone: "active" } as const;
  }
  if (input.activeTab.kind === "stella" || desktop.type === "connect") {
    return { lines, tone: "idle" } as const;
  }
  return {
    lines,
    tone: desktop.tone === "connected" ? "active" : desktop.tone,
  } as const;
};

// Without host permission Chrome hides tab.url. Only the extension's own
// content script can answer, and it runs only on trusted stella pages.
const tabKind = async (id: number, url: string | undefined) => {
  if (url !== undefined) {
    return activeTabKind({ id, url });
  }
  const reply = await Result.tryPromise(
    async (): Promise<unknown> =>
      await chrome.tabs.sendMessage(id, STELLA_ORIGIN_QUERY, { frameId: 0 }),
  );
  return reply.isOk() && typeof reply.value === "string"
    ? activeTabKind({ id, url: reply.value })
    : activeTabKind(null);
};

let revision = 0;

/** Each visible window has its own toolbar. A newer sync supersedes any
 * outstanding reads when a tab navigates or permissions change. */
export const syncActionIcon = async (): Promise<void> => {
  const current = ++revision;
  const [tabs, controller, desktopState, desktopAllowed, granted, notices] =
    await Promise.all([
      chrome.tabs.query({ active: true }),
      readBrowserController(),
      readDesktopLinkState(),
      hasDesktopLinkAccess(),
      hasAllSiteAccess(),
      readDownloadNotices(),
    ]);
  const notice = downloadNoticeMessage(notices);
  await Promise.all(
    tabs.map(async (tab) => {
      const tabId = tab.id;
      if (tabId === undefined || current !== revision) {
        return;
      }
      const activeTab = await tabKind(tabId, tab.url);
      if (current !== revision) {
        return;
      }
      const { lines, tone } = actionIndicator({
        activeTab,
        controller,
        desktopAllowed,
        desktopState,
        granted,
      });
      const title =
        notice === null
          ? [
              chrome.i18n.getMessage("extensionName"),
              ...lines.map(
                ([line, word]) =>
                  `${chrome.i18n.getMessage(line)} · ${chrome.i18n.getMessage(word)}`,
              ),
            ].join("\n")
          : chrome.i18n.getMessage(notice.name, notice.substitutions);
      await Promise.all([
        chrome.action.setIcon({ path: ICONS_BY_TONE[tone], tabId }),
        chrome.action.setTitle({ tabId, title }),
      ]);
    }),
  );
};
