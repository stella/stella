// The sign-in page with and without the driver.
import { writeFileSync } from "node:fs";

import {
  openPlainSafari,
  pageHolds,
  pagesAtWork,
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
const watch = async (safari, label) => {
  const start = Date.now();
  await safari.go(`${WEB}/workspaces`);
  let before = "";
  while (Date.now() - start < 75_000) {
    const look = await safari.evaluate(LOOK);
    const now = JSON.stringify(look);
    if (now !== before) {
      say(`${label}, signed out, ${Date.now() - start} ms: ${now}`);
      say(`without a whole answer: ${await openRequests()}`);
      before = now;
    }
    if (look.form && look.state === "complete") {
      return;
    }
    await wait(500);
  }
  say(`${label}, signed out, still loading: ${await openRequests()}`);
  throw new Error("the form did not show in 75 s");
};
// What an empty page gets from this Mac: frames, a picture surface, a transition.
const MACHINE = `
  const within = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve("not in 3 s"), 3000))]);
  let frames = 0;
  const count = () => { frames += 1; requestAnimationFrame(count); };
  requestAnimationFrame(count);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const start = performance.now();
  const frame = await within(new Promise((resolve) => requestAnimationFrame(() => resolve("came"))));
  const frameMs = Math.round(performance.now() - start);
  const seen = await within(new Promise((resolve) => new IntersectionObserver(() => resolve("came")).observe(document.documentElement)));
  const before = performance.now();
  const surface = document.createElement("canvas").getContext("webgl2") === null ? "none" : "there";
  const surfaceMs = Math.round(performance.now() - before);
  const transition = document.startViewTransition ? await within(document.startViewTransition(() => {}).finished.then(() => "ended", (error) => error.name)) : "unknown";
  return { shown: document.visibilityState, focused: document.hasFocus(), framesIn5s: frames, frame, frameMs, seen, surface, surfaceMs, transition };
`;
const FRAMES_PAGE = `<!doctype html><title>counting</title><p>Counting</p><script>let frames = 0; const count = () => { frames += 1; requestAnimationFrame(count); }; requestAnimationFrame(count); setTimeout(() => { document.title = "frames in 5 s: " + frames; }, 5000);</script>`;
const openRequestsNow = async (label) =>
  say(`${label}, without a whole answer: ${await openRequests()}`);

/** The same steps for one build: with the driver, then without it. */
const look = async (label) => {
  await fetch(`http://127.0.0.1:3445/${label}`, {
    signal: AbortSignal.timeout(5000),
  });
  const { safari } = await openPage();
  try {
    if (label === "candidate") {
      await safari.go(`${WEB}/safari-runner/open`);
      await wait(2000);
      say(`empty page ${JSON.stringify(await safari.evaluateAsync(MACHINE))}`);
    }
    await watch(safari, label);
    say(`${label}, driven: the form shows`);
  } catch (error) {
    say(`${label}, the driver stopped: ${String(error.message).slice(0, 200)}`);
    await openRequestsNow(label);
    await pagesAtWork(`${label}, driven`);
  }
  await screen(`${label}-driven`);
  await safari.quit();

  await openPlainSafari(`${WEB}/workspaces`);
  await wait(20_000);
  await pageHolds("Continue with SSO");
  say(`${label}, windows ${JSON.stringify(await windowsOfSafari())}`);
  await openRequestsNow(label);
  await screen(`${label}-plain`);
  await pagesAtWork(`${label}, not driven`);
  await quitPlainSafari();
  await wait(2000);
};

writeFileSync(process.env.OPEN_PAGE, FRAMES_PAGE);
await openPlainSafari(`${WEB}/safari-runner/open`);
await wait(9000);
say(`not driven, plain page ${JSON.stringify(await windowsOfSafari())}`);
await quitPlainSafari();
await wait(2000);
await look("candidate");
await look("released");
