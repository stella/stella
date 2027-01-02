// Which colour a page names for the browser's bar, and what the Safari nobody
// drives makes of it, light and dark.
import { writeFileSync } from "node:fs";

import {
  openPlainSafari,
  quitPlainSafari,
  say,
  screen,
  script,
  wait,
} from "./driver.mjs";
import { WEB } from "./page.mjs";

const control = async (what) => {
  const answer = await fetch(`http://127.0.0.1:3445/${what}`, {
    signal: AbortSignal.timeout(5000),
  });
  return await answer.text();
};
const notesNow = async () =>
  JSON.parse(await control("seen")).map((note) => JSON.parse(note));
/** Opens a page and waits until it has stood for a while, or for 45 s. */
const look = async (name, path) => {
  await control("record");
  await openPlainSafari(`${WEB}${path}`);
  const end = Date.now() + 45_000;
  let notes = [];
  do {
    await wait(1500);
    notes = await notesNow();
  } while (!notes.some(({ due }) => due >= 8000) && Date.now() < end);
  await screen(name);
  await quitPlainSafari();
  await wait(1500);
  return notes;
};
/** The same for a page that tells nothing. */
const show = async (name) => {
  await openPlainSafari(`${WEB}/safari-runner/open`);
  await wait(5000);
  await screen(name);
  await quitPlainSafari();
  await wait(1500);
};

// Two pages without the app, so a bar that takes no colour at all is known.
const PAGES = {
  "named-green": `<!doctype html><meta name="theme-color" content="rgb(0 160 60)"><title>named</title><body style="background:white">The head names green</body>`,
  "painted-green": `<!doctype html><title>painted</title><body style="background:rgb(0 160 60)">The body is green</body>`,
};
const APP = { "sign-in": "/workspaces", ordinary: "/law/cze/statutes" };

const setDark = async (dark) =>
  await script(
    `tell application "System Events" to tell appearance preferences\nset dark mode to ${dark}\nreturn dark mode\nend tell`,
  );

for (const scheme of ["light", "dark"]) {
  const set = await setDark(scheme === "dark");
  say(`${scheme}: the system's dark mode is ${JSON.stringify(set)}`);
  for (const [name, page] of Object.entries(PAGES)) {
    writeFileSync(process.env.OPEN_PAGE, page);
    await show(`${scheme}-${name}`);
  }
  for (const build of ["second"]) {
    await control(build);
    for (const [name, path] of Object.entries(APP)) {
      const notes = await look(`${scheme}-${build}-${name}`, path);
      const { counts, ...last } = notes.findLast(({ due }) => due) ?? {};
      const pixels = Object.entries(counts ?? {}).filter(([label]) =>
        label.includes("pixel"),
      );
      say(
        `${scheme}, ${build}, ${name}: ${JSON.stringify({ ...last, pixels: Object.fromEntries(pixels) })}`,
      );
    }
  }
}
await setDark(false);
