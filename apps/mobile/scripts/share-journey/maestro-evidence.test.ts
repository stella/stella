import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { copyMaestroEvidence } from "./maestro-evidence";

const BUDGET = 100;
const OLD = "2026-01-01_100000/Send once";
const NEW = "2026-01-01_100500/Send once";

let root = "";
let home = "";
let target = "";

const write = (file: string, content: string) => {
  const full = path.join(home, ".maestro/tests", file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
};

const link = (to: string, file: string) => {
  const full = path.join(home, ".maestro/tests", file);
  mkdirSync(path.dirname(full), { recursive: true });
  symlinkSync(to, full);
};

const landed = () =>
  Object.fromEntries(
    readdirSync(target)
      .toSorted()
      .map((name) => [name, readFileSync(path.join(target, name), "utf-8")]),
  );

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "maestro-evidence-"));
  home = path.join(root, "home");
  target = path.join(root, "target");
  mkdirSync(home);
  mkdirSync(target);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("only screenshots and element trees land, newest run first and without step arguments", () => {
  write(`${OLD}/screenshots/step-001-tapOnElement-Send.png`, "old image");
  write(`${NEW}/screenshots/step-002-openLink-app_thread_1.png`, "new image");
  write(`${NEW}/screenshots/final.png`, "final image");
  write(`${NEW}/screen-hierarchy/step-002-openLink-app_thread_1.json`, "tree");
  write(`${NEW}/screenshots/step-003-scroll.png`, "x".repeat(BUDGET + 1));

  for (const file of [
    "manifest.json",
    "commands.json",
    "logs/maestro.log",
    "logs/device.json",
    "screen-recording.mp4",
    "startRecording/flow.mp4",
    "takeScreenshot/named.png",
    "ai-analysis/page.png",
    "screenshots/step-001.json",
    "screenshots/nested/step-001.png",
    "screen-hierarchy/step-001.png",
  ]) {
    write(`${NEW}/${file}`, "forbidden");
  }
  const outside = path.join(root, "outside");
  mkdirSync(path.join(outside, "screenshots"), { recursive: true });
  const secret = path.join(outside, "screenshots/step-009.png");
  writeFileSync(secret, "forbidden");
  link(secret, `${NEW}/screenshots/step-009.png`);
  link(path.dirname(secret), "2026-01-01_100600/Linked kind/screenshots");
  link(outside, "2026-01-01_100600/Linked flow");

  const summary = copyMaestroEvidence({ home, target, budget: BUDGET });

  expect(landed()).toEqual({
    "maestro-001-Send-once-screen-hierarchy-step-002-openLink.json": "tree",
    "maestro-002-Send-once-screenshots-step-002-openLink.png": "new image",
    "maestro-003-Send-once-screenshots-final.png": "final image",
    "maestro-004-Send-once-screenshots-step-001-tapOnElement.png": "old image",
  });
  expect(summary).toEqual(["Maestro evidence: 4 of 5 files copied."]);
});

test("the files together stay within the budget", () => {
  write(`${OLD}/screenshots/step-001.png`, "x".repeat(60));
  write(`${NEW}/screenshots/step-001.png`, "y".repeat(60));

  copyMaestroEvidence({ home, target, budget: BUDGET });

  expect(Object.values(landed())).toEqual(["y".repeat(60)]);
});

test("a home without Maestro output reports the missing element tree", () => {
  expect(copyMaestroEvidence({ home, target, budget: BUDGET })).toEqual([
    "Maestro evidence: 0 of 0 files copied.",
    "No Maestro element tree found",
  ]);
});
