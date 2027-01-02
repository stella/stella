// What a person does in the app, with the driver's own clicks and keys.
import { openChrome } from "./chrome.mjs";
import { openSafari, say, wait } from "./driver.mjs";

export const WEB = "https://localhost:3443";
export const API = "https://localhost:3444";
const PATIENCE_MS = 45_000;

const VISIBLE = `const visible = (node) => { const box = node.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== "hidden"; };`;
const NAMED = `${VISIBLE} const [css, name] = arguments; const named = (node) => (node.getAttribute("aria-label") ?? node.innerText ?? "").trim(); return [...document.querySelectorAll(css)].find((node) => visible(node) && (name === null || named(node) === name)) ?? null;`;

export const until = async (what, look, patience = PATIENCE_MS) => {
  const end = Date.now() + patience;
  for (;;) {
    const found = await look();
    if (found) {
      return found;
    }
    if (Date.now() > end) {
      throw new Error(`waited in vain for ${what}`);
    }
    await wait(250);
  }
};

export const openPage = async () => {
  const safari =
    process.env.BROWSER_NAME === "chrome"
      ? await openChrome()
      : await openSafari();
  const see = async (css, name = null) =>
    await safari.element(NAMED, css, name);
  const click = async (css, name = null) => {
    const target = await until(
      `${css} ${name ?? ""}`,
      async () => await see(css, name),
    );
    await safari.click(target);
  };
  const texts = async (css) =>
    await safari.evaluate(
      `return [...document.querySelectorAll(${JSON.stringify(css)})].map((node) => node.innerText).join(" ")`,
    );
  const panel = '[data-slot="inspector-panel-header"]';
  // While a matter loads, a second strip of tabs stands in for the real one,
  // which alone carries the measured copy of its tabs.
  const strip =
    '[data-slot="workspace-view-switcher"]:has([data-slot="workspace-view-measure"][data-measured])';
  const pressTable = async () => {
    const tab = await see(`${strip} [role="tab"]`, "Table");
    if (tab !== undefined) {
      await safari.click(tab);
      return;
    }
    await click(`${strip} [data-slot="workspace-view-overflow-trigger"]`);
    // A new measure can turn the menu's entry into a tab: then look again.
    const entry = await until(
      "the view in the menu",
      async () => await see('[role="menuitem"]', "Table"),
      3000,
    );
    await safari.click(entry);
  };
  /** A narrow strip keeps the view in its menu; the open view is a tab. */
  const openTable = async () => {
    await until("the matter's tabs", async () => await see(strip));
    await until("the table", async () => {
      if (await see(`${strip} [role="tab"][aria-selected="true"]`, "Table")) {
        return true;
      }
      try {
        await pressTable();
      } catch (error) {
        say(`table: ${String(error.message).slice(0, 160)}`);
      }
      await wait(1000);
      return false;
    });
  };
  return {
    safari,
    see,
    click,
    texts,
    openMatter: async ({ id, viewId }) => {
      await safari.go(`${WEB}/workspaces/${id}/${viewId}`);
      await openTable();
    },
    openFile: async (name) => await click('[role="grid"] button', name),
    startEditing: async () => {
      await click(".layout-run-text");
      await until(
        "an editable document",
        async () =>
          await see('[aria-label="Document content"][contenteditable="true"]'),
      );
    },
    /** Clicks into the first line of the open document and types into it. */
    typeIntoDocument: async (text) => {
      await click(".layout-run-text");
      await until(
        "an editable document",
        async () =>
          await see('[aria-label="Document content"][contenteditable="true"]'),
      );
      await safari.keys("\uE010", "\uE012", text);
      await until("the typed text", async () =>
        (await texts(".layout-run-text")).includes(text),
      );
    },
    panelText: async () => (await texts(panel)).replaceAll(/\s+/gu, " "),
    closePanel: async () => await click(`${panel} button`, "Close"),
    clickSearch: async () =>
      await click('[data-slot="sidebar"] button', "Search"),
    openLegalDatabase: async () =>
      await click('a[href="/law"], a[href^="/law?"]'),
    signOut: async (email) => {
      const account = await until(
        "the account menu",
        async () =>
          await safari.element(
            `${VISIBLE} const [email] = arguments; return [...document.querySelectorAll('[data-slot="sidebar"] button')].find((node) => visible(node) && node.innerText.includes(email)) ?? null;`,
            email,
          ),
      );
      await safari.click(account);
      await click('[role="menuitem"]', "Sign out");
    },
    /** Every message a person would read now, shortened. */
    words: async () =>
      (
        await texts(
          '[role="alertdialog"], [role="dialog"], [role="alert"], [role="status"]',
        )
      )
        .replaceAll(/\s+/gu, " ")
        .slice(0, 300),
    path: async () => await safari.evaluate("return location.pathname"),
  };
};

/** Returns statuses only: the code never leaves the page. */
export const SIGN_IN = `
  const [email, professionalUse] = args;
  const ask = (path, options) => fetch("${API}" + path, { credentials: "include", ...options });
  const post = (path, body) => ask("/api/auth/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const sent = await post("email-otp/send-verification-otp", { email, type: "sign-in" });
  if (!sent.ok) return [sent.status];
  const { otp } = await (await ask("/dev-public/last-otp?email=" + encodeURIComponent(email))).json();
  const entered = await post("sign-in/email-otp", { email, otp, ...professionalUse });
  const [organization] = await (await ask("/api/auth/organization/list")).json();
  const active = await post("organization/set-active", { organizationId: organization.id });
  return [sent.status, entered.status, active.status];
`;

/** Signs a made-up person in; only the two statuses leave the page. */
export const signIn = async ({ safari }, email, professionalUse) => {
  await safari.go(`${WEB}/safari-runner/open`);
  await until(
    "the empty page",
    async () =>
      (await safari.evaluate(
        "return location.pathname + document.readyState",
      )) === "/safari-runner/opencomplete",
  );
  const answer = await safari.evaluateAsync(SIGN_IN, email, professionalUse);
  say(`sign-in ${JSON.stringify(answer)}`);
};

/** The kinds of requests that have no whole answer yet. */
export const openRequests = async () => {
  const answer = await fetch("http://127.0.0.1:3445/open", {
    signal: AbortSignal.timeout(5000),
  });
  return await answer.text();
};
