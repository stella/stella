import type { Page } from "@playwright/test";
import path from "node:path";

/**
 * The built task pane in a browser: its files are answered from the build and
 * Office is stood in for, so nothing is served and nothing leaves the
 * machine. Both origins are `.invalid` names, which resolve nowhere; the
 * `test:browser` script builds with the same two.
 */
const PANE_ORIGIN = "https://pane.outlook.invalid";
const API_ORIGIN = "https://api.outlook.invalid";
const BUILD_DIRECTORY = path.resolve(import.meta.dirname, "../dist/browser");

type TaskPaneOptions = {
  /** Whether this Outlook can open the sign-in window. */
  dialogs: "supported" | "unsupported";
  /** `later`: the pane has been open on this device before. `no-memory`: the
   *  device lets it remember nothing. */
  start: "first" | "later" | "no-memory";
  width: number;
};

/** Opens the pane signed out, as a person who just added stella sees it. */
export const openTaskPane = async (
  page: Page,
  { dialogs, start, width }: TaskPaneOptions,
) => {
  await page.setViewportSize({ height: 720, width });
  await page.route("**/*", async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin === PANE_ORIGIN) {
      await route.fulfill({
        path: path.join(BUILD_DIRECTORY, pathname),
      });
      return;
    }
    if (
      origin === API_ORIGIN &&
      pathname.endsWith("/.well-known/oauth-authorization-server")
    ) {
      await route.fulfill({
        json: {
          authorization_endpoint: `${API_ORIGIN}/authorize`,
          code_challenge_methods_supported: ["S256"],
          issuer: API_ORIGIN,
          registration_endpoint: `${API_ORIGIN}/register`,
          token_endpoint: `${API_ORIGIN}/token`,
        },
      });
      return;
    }
    if (origin === API_ORIGIN && pathname === "/register") {
      await route.fulfill({ json: { client_id: "sample-client" } });
      return;
    }
    // Office's own script among them: `installOffice` stands in for it.
    await route.fulfill({ body: "", contentType: "text/javascript" });
  });
  await page.addInitScript(installOffice, dialogs === "supported");
  if (start === "later") {
    await page.addInitScript(() => {
      localStorage.setItem("stella.outlook.started.v1", "1");
    });
  }
  if (start === "no-memory") {
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
    });
  }
  await page.goto(`${PANE_ORIGIN}/taskpane.html`);
};

/** The part of Office the signed-out pane calls. The person closes the
 *  sign-in window as soon as it opens, which Office reports as 12006. */
const installOffice = (dialogsSupported: boolean) => {
  const DIALOG_CLOSED = 12_006;
  type Callback = (result: { status: string; value: unknown }) => void;
  const noop = () => undefined;
  const dialog = {
    addEventHandler: (
      type: string,
      handler: (event: { error: number }) => void,
    ) => {
      if (type === "dialogEvent") {
        setTimeout(() => {
          handler({ error: DIALOG_CLOSED });
        }, 0);
      }
    },
    close: noop,
  };
  Object.assign(window, {
    Office: {
      AsyncResultStatus: { Succeeded: "succeeded" },
      EventType: {
        DialogEventReceived: "dialogEvent",
        DialogMessageReceived: "dialogMessage",
        ItemChanged: "itemChanged",
      },
      context: {
        displayLanguage: "en-US",
        mailbox: {
          addHandlerAsync: noop,
          item: null,
          removeHandlerAsync: noop,
          userProfile: {
            displayName: "Alex Novak",
            emailAddress: "alex@lawfirm.example",
          },
        },
        requirements: { isSetSupported: () => dialogsSupported },
        ui: {
          displayDialogAsync: (
            _url: string,
            _options: unknown,
            callback: Callback,
          ) => {
            setTimeout(() => {
              callback({ status: "succeeded", value: dialog });
            }, 0);
          },
        },
      },
      onReady: async () => await Promise.resolve(),
    },
  });
};
