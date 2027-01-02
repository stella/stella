// Which functions keep the page busy, in the Safari nobody drives.
import { execFileSync } from "node:child_process";

import {
  openPlainSafari,
  pageHolds,
  quitPlainSafari,
  say,
  screen,
  wait,
} from "./driver.mjs";
import { WEB } from "./page.mjs";

const control = async (what) => {
  const answer = await fetch(`http://127.0.0.1:3445/${what}`, {
    signal: AbortSignal.timeout(5000),
  });
  return await answer.text();
};

const pagesNow = (label) => {
  const pages = execFileSync("ps", ["-Ao", "pcpu=,time=,comm="], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((row) => row.includes("com.apple.WebKit.WebContent"))
    .map((row) => row.trim().split(/\s+/u).slice(0, 2).join(" % "));
  say(`${label}, page processes: ${pages.join("; ")}`);
};

for (const build of ["candidate", "released"]) {
  await control(build);
  await control("record");
  await openPlainSafari(`${WEB}/workspaces`);
  await wait(25_000);
  const notes = JSON.parse(await control("notes")).map((note) =>
    JSON.parse(note),
  );
  say(`${build}: ${notes.length} notes`);
  for (const { stack, ...rest } of notes) {
    say(`${build} ${JSON.stringify(rest)}`);
    for (const call of (stack ?? "").split("\n").slice(0, 45)) {
      say(`    ${call.replace("https://localhost:3443", "").slice(0, 150)}`);
    }
  }
  pagesNow(build);
  await pageHolds("Continue with SSO");
  await screen(`busy-${build}`);
  await quitPlainSafari();
  await wait(2000);
}

// The public sign-in page as it is served, once and only looked at.
await openPlainSafari("https://my.stll.app/auth");
await wait(15_000);
pagesNow("served page after 15 s");
await wait(10_000);
pagesNow("served page after 25 s");
await pageHolds("Continue with SSO");
await screen("busy-served");
await quitPlainSafari();
