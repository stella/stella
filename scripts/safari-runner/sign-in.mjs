// Signs the seeded made-up person in, in Safari, and reads what the app shows.
import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";

import { openSafari, say, screen, wait } from "./driver.mjs";

const API = "https://localhost:3444";
const WEB = "https://localhost:3443";
const PERSON = "test@stella.dev";

// Returns statuses only: the code never leaves the page.
const SIGN_IN = `
  const [email, professionalUse] = args;
  const post = (path, body) => fetch("/api/auth/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const sent = await post("email-otp/send-verification-otp", { email, type: "sign-in" });
  const { otp } = await (await fetch("/dev-public/last-otp?email=" + encodeURIComponent(email))).json();
  const entered = await post("sign-in/email-otp", { email, otp, ...professionalUse });
  return [sent.status, entered.status];
`;

const safari = await openSafari();
try {
  say(`Safari ${safari.capabilities.browserVersion}`);
  await safari.go(`${API}/live`);
  const signedIn = await safari.evaluateAsync(SIGN_IN, PERSON, {
    [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
      PROFESSIONAL_USE_STATEMENT_VERSION,
  });
  say(`sign-in ${JSON.stringify(signedIn)}`);
  await safari.go(`${WEB}/workspaces`);
  let shown;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await wait(1000);
    shown = await safari.evaluate(
      `return { path: location.pathname, main: (document.querySelector("main")?.innerText ?? "").length, rows: document.querySelectorAll('a[href*="/workspaces/"]').length, protocols: [...new Set(performance.getEntriesByType("resource").map((entry) => entry.nextHopProtocol))] }`,
    );
    if (shown.rows > 0) {
      break;
    }
  }
  say(`matters ${JSON.stringify(shown)}`);
  await screen("signed-in");
  const ok = shown.path.startsWith("/workspaces") && shown.rows > 0;
  say(`sign-in ${ok ? "ok" : "not ok"}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  await safari.quit();
}
