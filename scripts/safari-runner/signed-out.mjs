// The sign-in page with and without the driver.
import {
  openPlainSafari,
  pageHolds,
  quitPlainSafari,
  say,
  screen,
  wait,
  windowsOfSafari,
} from "./driver.mjs";
import { openPage, openRequests, WEB } from "./page.mjs";

// The page before any sign-in: when its form shows, when loading ends, and
// what it still waits for. Addresses outside this machine only by their host.
const LOOK = `
  const shows = (node) => node.getBoundingClientRect().width > 0;
  const own = ["localhost:3443", "localhost:3444", "127.0.0.1:3444", ""];
  const hosts = performance.getEntriesByType("resource").map(({ name }) => new URL(name).host).filter((host) => !own.includes(host));
  return { path: location.pathname, state: document.readyState, form: [...document.querySelectorAll("main input, main button, form input, form button")].some(shows), outside: [...new Set(hosts)] };
`;
const { safari } = await openPage();
const watch = async () => {
  const start = Date.now();
  await safari.go(`${WEB}/workspaces`);
  let before = "";
  while (Date.now() - start < 75_000) {
    const look = await safari.evaluate(LOOK);
    const now = JSON.stringify(look);
    if (now !== before) {
      say(`signed out, ${Date.now() - start} ms: ${now}`);
      say(`without a whole answer: ${await openRequests()}`);
      before = now;
    }
    if (look.form && look.state === "complete") {
      return;
    }
    await wait(500);
  }
  say(`signed out, still loading: ${await openRequests()}`);
  await screen("signed-out");
};
try {
  await watch();
} catch (error) {
  say(`signed out, the driver stopped: ${String(error.message).slice(0, 200)}`);
  say(`without a whole answer: ${await openRequests()}`);
}
await safari.quit();

await openPlainSafari(`${WEB}/workspaces`);
await wait(10_000);
await pageHolds("Continue with SSO");
say(`windows ${JSON.stringify(await windowsOfSafari())}`);
say(`without a whole answer: ${await openRequests()}`);
await screen("signed-out-plain");
await quitPlainSafari();
