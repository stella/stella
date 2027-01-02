// Whether the page of two builds settles in the Safari nobody drives, with
// this Mac's own canvas and no help.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

import {
  openPlainSafari,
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
const notesNow = async () =>
  JSON.parse(await control("notes")).map((note) => JSON.parse(note));

const pagesNow = (label) => {
  const pages = execFileSync("ps", ["-Ao", "pcpu=,time=,comm="], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((row) => row.includes("com.apple.WebKit.WebContent"))
    .map((row) => row.trim().split(/\s+/u).slice(0, 2).join(" % "));
  say(`${label}, page processes: ${pages.join("; ")}`);
};

// A page without the app: every step of reading one pixel on its own.
const CANVAS_PAGE = `<!doctype html><title>canvas</title><p>Canvas</p><script>
const result = {};
const step = (name, run) => { try { result[name] = String(run()); } catch (error) { result[name] = error.name + ": " + error.message; } };
const read = (name, size, options) => {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  let context = null;
  step(name + ", context", () => { context = canvas.getContext("2d", options); return context === null ? "null" : "there"; });
  step(name + ", fill", () => { context.fillStyle = "rgb(1 2 3)"; context.fillRect(0, 0, size, size); return "done"; });
  step(name + ", read", () => { const image = context.getImageData(0, 0, 1, 1); return image && image.data ? [...image.data].join(" ") : "no data"; });
};
read("1 pixel", 1);
read("1 pixel, read often", 1, { willReadFrequently: true });
read("300 pixels", 300);
step("webgl", () => document.createElement("canvas").getContext("webgl") === null ? "null" : "there");
navigator.sendBeacon("/safari-runner/note", JSON.stringify(result));
</script>`;

writeFileSync(process.env.OPEN_PAGE, CANVAS_PAGE);
await control("record");
await openPlainSafari(`${WEB}/safari-runner/open`);
await wait(12_000);
for (const note of await notesNow()) {
  say(`plain page ${JSON.stringify(note)}`);
}
await quitPlainSafari();
await wait(2000);

for (const build of ["candidate", "second"]) {
  await control(build);
  const label = `${build}, as it is`;
  await control("record");
  await openPlainSafari(`${WEB}/workspaces`);
  await wait(18_000);
  const notes = await notesNow();
  const last = notes.at(-1);
  say(
    `${label}: ${notes.length} notes, the last ${JSON.stringify({ ...last, stack: undefined })}`,
  );
  for (const { due, state, text, form, tint, transitionsOff } of notes) {
    if (due !== undefined) {
      say(
        `${label}, after ${due} ms: ${JSON.stringify({ state, text, form, tint, transitionsOff })}`,
      );
    }
  }
  for (const note of notes.filter(({ error, refused }) => error || refused)) {
    say(`${label}: ${note.error ?? note.refused}`);
  }
  pagesNow(label);
  await screen(`busy-${build}`);
  await quitPlainSafari();
  await wait(2000);
}
