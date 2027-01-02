// Signs the seeded made-up person in, in Safari, and reads what the app shows.
import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";

import { say, screen, wait } from "./driver.mjs";
import { openPage, openRequests, signIn, WEB } from "./page.mjs";

const page = await openPage();
const { safari } = page;
let shown;
try {
  say(`Safari ${safari.capabilities.browserVersion}`);
  await signIn(page, "test@stella.dev", {
    [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
      PROFESSIONAL_USE_STATEMENT_VERSION,
  });
  await safari.go(`${WEB}/workspaces`);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await wait(1000);
    shown = await safari.evaluate(
      `return { path: location.pathname, state: document.readyState, main: (document.querySelector("main")?.innerText ?? "").length, rows: document.querySelectorAll('a[href*="/workspaces/"]').length, protocols: [...new Set(performance.getEntriesByType("resource").map((entry) => entry.nextHopProtocol))] }`,
    );
    if (shown.rows > 0) {
      break;
    }
  }
} catch (error) {
  say(`stopped: ${String(error.message).slice(0, 300)}`);
}
say(`matters ${JSON.stringify(shown)}`);
say(`without a whole answer: ${await openRequests()}`);
await screen("signed-in");
const ok = shown?.path.startsWith("/workspaces") && shown.rows > 0;
say(`sign-in ${ok ? "ok" : "not ok"}`);
process.exitCode = ok ? 0 : 1;
await safari.quit();
