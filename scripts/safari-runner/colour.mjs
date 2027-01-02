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
const look = async (name, path, ms) => {
  await control("record");
  await openPlainSafari(`${WEB}${path}`);
  await wait(ms);
  const notes = JSON.parse(await control("notes")).map((note) =>
    JSON.parse(note),
  );
  await screen(name);
  await quitPlainSafari();
  await wait(1500);
  return notes;
};

// Two pages without the app, so a bar that takes no colour at all is known.
const PAGES = {
  "named-green": `<!doctype html><meta name="theme-color" content="rgb(0 160 60)"><title>named</title><body style="background:white">The head names green</body>`,
  "painted-green": `<!doctype html><title>painted</title><body style="background:rgb(0 160 60)">The body is green</body>`,
};
const APP = { "sign-in": "/workspaces", ordinary: "/law/cze/statutes" };

for (const scheme of ["light", "dark"]) {
  const set = await script(
    `tell application "System Events" to tell appearance preferences\nset dark mode to ${scheme === "dark"}\nreturn dark mode\nend tell`,
  );
  say(`${scheme}: the system's dark mode is ${JSON.stringify(set)}`);
  for (const [name, page] of Object.entries(PAGES)) {
    writeFileSync(process.env.OPEN_PAGE, page);
    await look(`${scheme}-${name}`, "/safari-runner/open", 4000);
  }
  for (const build of ["second", "candidate"]) {
    await control(build);
    for (const [name, path] of Object.entries(APP)) {
      const notes = await look(`${scheme}-${build}-${name}`, path, 11_000);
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
