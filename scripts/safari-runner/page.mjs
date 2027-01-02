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
  /** Looks again when something stood in the way, as a person would. */
  const click = async (css, name = null) => {
    let refusals = 0;
    await until(`a click on ${css} ${name ?? ""}`, async () => {
      const target = await see(css, name);
      if (target === undefined) {
        return false;
      }
      try {
        await safari.click(target);
        return true;
      } catch (error) {
        refusals += 1;
        if (refusals <= 3) {
          say(`click: ${String(error.message).slice(-60)}`);
        }
        return false;
      }
    });
  };
  const texts = async (css) =>
    await safari.evaluate(
      `return [...document.querySelectorAll(${JSON.stringify(css)})].map((node) => node.innerText).join(" ")`,
    );
  const panel = '[data-slot="inspector-panel-header"]';
  /** Opens a view of a matter, once the page before it is gone. */
  const openView = async ({ id, viewId }) => {
    const path = `/workspaces/${id}/${viewId}`;
    await safari.evaluate("window.before = true");
    await safari.go(`${WEB}${path}`);
    await until(
      "the new page",
      async () =>
        await safari
          .evaluate(
            `return window.before !== true && location.pathname === ${JSON.stringify(path)}`,
          )
          .catch(() => false),
    );
  };
  return {
    safari,
    see,
    click,
    texts,
    openOverview: openView,
    openMatter: async (matter) => {
      await openView(matter);
      await until("the table", async () => await see('[role="grid"]'));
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
