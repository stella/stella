import type { Page, Route } from "@playwright/test";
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
  /** Outlook's display language, as it reports it. */
  language?: string;
  /** `later`: the pane has been open on this device before. `no-memory`: the
   *  device lets it remember nothing. */
  start: "first" | "later" | "no-memory";
  theme?: keyof typeof OUTLOOK_THEME;
  width: number;
  /** Signed in with mail to work on; signed out without it. */
  session?: Session;
};

/** `draft`: a message being written, which Outlook gives no id; `id` names it
 *  to the test alone. */
export type SampleMessage = {
  /** `withheld`: Outlook lists a file and hands over neither it nor the email. */
  attachments?: "withheld";
  body: string;
  /** How a draft was started, in Outlook's word; not said without it. */
  composeType?: "forward" | "newMail" | "reply";
  id: string;
  kind: "draft" | "received";
  subject: string;
};

/** Outlook's own backgrounds, as it reports them. */
export const OUTLOOK_THEME = { dark: "#292929", light: "#FFFFFF" } as const;

/** Outlook changes its theme while the pane is open. */
export const changeTheme = async (
  page: Page,
  theme: keyof typeof OUTLOOK_THEME,
) => {
  await page.evaluate((bodyBackgroundColor) => {
    window.dispatchEvent(
      new CustomEvent("test:theme-changed", { detail: bodyBackgroundColor }),
    );
  }, OUTLOOK_THEME[theme]);
};

type Session = {
  /** Answers a call to stella's API, sign-in apart. */
  answer: (route: Route, pathname: string) => Promise<void>;
  /** The mailbox, its first message selected. */
  messages: SampleMessage[];
};

const CORS = {
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "*",
  "access-control-allow-origin": "*",
};

/** An answer of stella's API, readable from the pane's origin. */
export const answerJson = async (route: Route, json: unknown, status = 200) => {
  await route.fulfill({ headers: CORS, json, status });
};

/** Outlook moves to another message, or to none. `unheard`: the pane has not been told
 *  yet, as in the moment before Outlook's event reaches it. */
export const selectMessage = async (
  page: Page,
  id: string | null,
  event: "heard" | "unheard",
) => {
  await page.evaluate((selected) => {
    document.documentElement.dataset["selected"] = selected;
    window.dispatchEvent(new Event("test:select-message"));
  }, id ?? "");
  if (event === "heard") {
    await page.evaluate(() => {
      window.dispatchEvent(new Event("test:item-changed"));
    });
  }
};

/** Opens the pane: signed out, as a person who just added stella sees it, or
 *  in a `session`. */
export const openTaskPane = async (
  page: Page,
  {
    dialogs,
    language = "en-US",
    session,
    start,
    theme = "light",
    width,
  }: TaskPaneOptions,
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
    if (origin === API_ORIGIN && session !== undefined) {
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ headers: CORS, status: 204 });
        return;
      }
      if (pathname === "/token") {
        await answerJson(route, {
          access_token: "sample-access",
          expires_in: 3600,
          token_type: "Bearer",
        });
        return;
      }
      await session.answer(route, pathname);
      return;
    }
    // Office's own script among them: `installOffice` stands in for it.
    await route.fulfill({ body: "", contentType: "text/javascript" });
  });
  await page.addInitScript(installOffice, {
    dialogsSupported: dialogs === "supported",
    displayLanguage: language,
    messages: session?.messages ?? [],
    themeBackground: OUTLOOK_THEME[theme],
  });
  if (session !== undefined) {
    await page.addInitScript((api) => {
      localStorage.setItem(
        "stella.outlook.grant.v1",
        JSON.stringify({
          clientId: "sample-client",
          issuer: api,
          refreshToken: "sample-refresh",
          resource: `${api}/v1`,
          tokenEndpoint: `${api}/token`,
        }),
      );
    }, API_ORIGIN);
  }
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

/** How Outlook treats the pane's reads from now on; `hold` keeps them open
 *  until `releaseReads`. */
export const setReads = async (
  page: Page,
  reads: "answer" | "fail" | "hold",
) => {
  await page.evaluate((value) => {
    document.documentElement.dataset["reads"] = value;
  }, reads);
};

/** Answers every read held so far. */
export const releaseReads = async (page: Page) => {
  await page.evaluate(() => {
    window.dispatchEvent(new Event("test:release-reads"));
  });
};

type OfficeOptions = {
  dialogsSupported: boolean;
  displayLanguage: string;
  messages: SampleMessage[];
  themeBackground: string;
};

/** The part of Office the pane calls. The person closes the sign-in window as
 *  soon as it opens, which Office reports as 12006. */
const installOffice = ({
  dialogsSupported,
  displayLanguage,
  messages,
  themeBackground,
}: OfficeOptions) => {
  const DIALOG_CLOSED = 12_006;
  type Callback = (result: {
    error?: { message: string };
    status: string;
    value: unknown;
  }) => void;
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
  const held: (() => void)[] = [];
  const read = (value: unknown, callback: Callback) => {
    const answer = () => callback({ status: "succeeded", value });
    const reads = document.documentElement.dataset["reads"];
    if (reads === "hold") {
      held.push(answer);
      return;
    }
    setTimeout(
      reads === "fail"
        ? () =>
            callback({
              error: { message: "Busy" },
              status: "failed",
              value: undefined,
            })
        : answer,
      0,
    );
  };
  window.addEventListener("test:release-reads", () => {
    for (const answer of held.splice(0)) {
      answer();
    }
  });
  const later = (value: unknown) => ({
    getAsync: (callback: Callback) => read(value, callback),
  });
  const draftItem = ({ body, composeType, id, subject }: SampleMessage) => ({
    bcc: later([]),
    body: {
      getAsync: (_type: string, callback: Callback) => read(body, callback),
      prependAsync: (_text: string, _options: unknown, callback: Callback) => {
        document.documentElement.dataset["insertedInto"] = id;
        read(undefined, callback);
      },
    },
    cc: later([]),
    from: later(undefined),
    getAttachmentsAsync: (callback: Callback) => read([], callback),
    getComposeTypeAsync: (callback: Callback) =>
      read({ coercionType: "html", composeType }, callback),
    subject: later(subject),
    to: later([]),
  });
  const receivedItem = ({ attachments, body, id, subject }: SampleMessage) => ({
    attachments:
      attachments === "withheld"
        ? [{ id: "file-1", isInline: false, name: "Terms.pdf", size: 1 }]
        : [],
    body: {
      getAsync: (_type: string, callback: Callback) => read(body, callback),
    },
    cc: [],
    // Kept on the page, where a test reads what the reply form was given.
    displayReplyForm: () => {
      document.documentElement.dataset["repliedTo"] = id;
    },
    from: {
      displayName: "Tomas Berg",
      emailAddress: "tomas.berg@northstar.example",
    },
    getAsFileAsync:
      attachments === "withheld"
        ? undefined
        : (callback: Callback) =>
            read(btoa(`Subject: ${subject}\r\n\r\n${body}`), callback),
    itemId: id,
    subject,
    to: [],
  });
  const readItem = (message: SampleMessage) =>
    message.kind === "draft" ? draftItem(message) : receivedItem(message);
  const [first] = messages;
  let itemChanged: () => void = noop;
  let themeChanged: (event: unknown) => void = noop;
  const mailbox: {
    addHandlerAsync: (type: string, handler: (event?: unknown) => void) => void;
    item: ReturnType<typeof readItem> | null;
    removeHandlerAsync: () => void;
    userProfile: { displayName: string; emailAddress: string };
  } = {
    addHandlerAsync: (type, handler) => {
      if (type === "officeThemeChanged") {
        themeChanged = handler;
        return;
      }
      itemChanged = handler;
    },
    item: first === undefined ? null : readItem(first),
    removeHandlerAsync: noop,
    userProfile: {
      displayName: "Alex Novak",
      emailAddress: "alex@lawfirm.example",
    },
  };
  window.addEventListener("test:select-message", () => {
    const id = document.documentElement.dataset["selected"];
    const selected = messages.find((message) => message.id === id);
    mailbox.item = selected === undefined ? null : readItem(selected);
  });
  window.addEventListener("test:item-changed", () => itemChanged());
  window.addEventListener("test:theme-changed", (event) => {
    if (event instanceof CustomEvent) {
      const bodyBackgroundColor: unknown = event.detail;
      themeChanged({ officeTheme: { bodyBackgroundColor } });
    }
  });
  Object.assign(window, {
    Office: {
      AsyncResultStatus: { Succeeded: "succeeded" },
      EventType: {
        DialogEventReceived: "dialogEvent",
        DialogMessageReceived: "dialogMessage",
        ItemChanged: "itemChanged",
        OfficeThemeChanged: "officeThemeChanged",
      },
      context: {
        displayLanguage,
        mailbox,
        officeTheme: { bodyBackgroundColor: themeBackground },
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
          // Kept on the page, where a test reads what the pane would be told.
          messageParent: (message: string, options: unknown) => {
            document.documentElement.dataset["toldThePane"] = JSON.stringify({
              message,
              options,
            });
          },
        },
      },
      onReady: async () => await Promise.resolve(),
    },
  });
};
