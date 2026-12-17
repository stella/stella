import { afterEach, describe, expect, test } from "bun:test";

import { actionIndicator, syncActionIcon } from "./action-icon";
import { DESKTOP_LINK_STATE } from "./desktop-link";
import { type PopupActiveTab, popupView } from "./popup-view";
import { STELLA_ORIGIN_QUERY } from "./trusted-origin";

const origin = "https://my.stll.app";
const activeTabs = [
  { kind: "stella", origin, tabId: 1 },
  { kind: "stella", origin, tabId: 2 },
  { kind: "stella", origin: "https://app.stll.app", tabId: 3 },
  { kind: "controllable" },
  { kind: "unsupported" },
] as const satisfies readonly PopupActiveTab[];

describe("extension toolbar", () => {
  test("the dot follows the website line on stella tabs and either line elsewhere", () => {
    for (const activeTab of activeTabs) {
      for (const controller of [null, { origin }]) {
        for (const granted of [false, true]) {
          const web = { activeTab, controller, granted };
          const paired = popupView(web).website.type === "connected";
          for (const desktopState of Object.values(DESKTOP_LINK_STATE)) {
            for (const desktopAllowed of [false, true]) {
              const { lines, tone } = actionIndicator({
                ...web,
                desktopAllowed,
                desktopState,
              });
              expect(lines[0]).toEqual([
                "lineWebsite",
                paired ? "statusConnected" : "lineConnect",
              ]);
              const desktop = desktopAllowed && activeTab.kind !== "stella";
              expect(tone === "active").toBe(
                paired ||
                  (desktop && desktopState === DESKTOP_LINK_STATE.connected),
              );
              expect(tone === "warning").toBe(
                !paired &&
                  desktop &&
                  desktopState === DESKTOP_LINK_STATE.incompatible,
              );
            }
          }
        }
      }
    }
  });

  const original = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  afterEach(() => {
    if (original) {
      Object.defineProperty(globalThis, "chrome", original);
    } else {
      Reflect.deleteProperty(globalThis, "chrome");
    }
  });

  test("each visible window gets its own icon, including before website access and after navigation", async () => {
    const icons = new Map<number, string>();
    const titles = new Map<number, string>();
    const session: Record<string, unknown> = {
      browserDesktopLink: DESKTOP_LINK_STATE.connected,
      browserController: { controllerId: "paired", origin },
    };
    let granted = false;
    let url: string | undefined;
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        action: {
          setIcon: ({ path, tabId }: { path: { 16: string }; tabId: number }) =>
            icons.set(tabId, path[16]),
          setTitle: ({ tabId, title }: { tabId: number; title: string }) =>
            titles.set(tabId, title),
        },
        i18n: { getMessage: (name: string) => name },
        permissions: {
          contains: ({ origins }: chrome.permissions.Permissions) =>
            origins === undefined || granted,
        },
        storage: { session: { get: () => session } },
        tabs: {
          query: () => [
            { id: 1, url },
            { id: 2, url: "https://www.justice.cz/" },
          ],
          sendMessage: (id: number, message: string) =>
            message === STELLA_ORIGIN_QUERY && id === 1 ? origin : null,
        },
      },
    });

    await syncActionIcon();
    expect(icons.get(1)).toBe("icon/16.png");
    expect(titles.get(1)).toContain("lineWebsite · lineConnect");
    expect(titles.get(1)).toContain("lineDesktop · statusConnected");
    expect(icons.get(2)).toBe("icon/16-active.png");

    granted = true;
    url = origin;
    await syncActionIcon();
    expect(icons.get(1)).toBe("icon/16-active.png");
    expect(titles.get(1)).toContain("lineWebsite · statusConnected");

    url = "https://app.stll.app";
    await syncActionIcon();
    expect(icons.get(1)).toBe("icon/16.png");
    expect(titles.get(1)).toContain("lineWebsite · lineConnect");

    url = "https://www.justice.cz/";
    session["browserDownloadNotices"] = { kept: 1, stopped: 0 };
    await syncActionIcon();
    expect(icons.get(1)).toBe("icon/16-active.png");
    expect(titles.get(1)).toBe("downloadKept");
  });
});
