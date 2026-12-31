import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import path from "node:path";

import { exerciseGroupOrder, FINAL_ORDER } from "../clipboard-group-order";
import { test } from "./desktop-app";
import type { StoredFile } from "./desktop-app";

const CLAUSE = "The tenant returns the keys on the last day of the lease.";
const ADDRESS = "Example Street 12, 110 00 Prague";

// The program and its windows' titles as Windows lists them.
const APP = "stella-desktop";
const CLIPS_TITLE = "stella clipboard";

const STEP_CHANGE_MS = 2000;
const LAST_STEPS_MS = 30_000;

/** The files that hold a text as it was copied, in either common encoding. */
const holding = (files: readonly StoredFile[], text: string) =>
  files
    .filter(({ content }) =>
      (["utf-8", "utf-16le"] as const).some((encoding) =>
        content.includes(Buffer.from(text, encoding)),
      ),
    )
    .map(({ file }) => file);

const clips = (page: Page) =>
  page.getByRole("list", { name: "Clipboard timeline" }).getByRole("listitem");

test("text copied in another program is found again and copied back, also after a crash", async ({
  app,
  computer,
}) => {
  const shown = () => computer.shownWindows(APP);
  await app.start();

  await test.step("setup is walked to its end without an account", async () => {
    const setup = await app.setup();
    const press = async (name: string) => {
      await setup.getByRole("button", { name, exact: true }).click();
    };
    const heading = (name: string) => setup.getByRole("heading", { name });
    // The opening plays by itself and hands over to the first step.
    await expect(heading("Connect your stella account")).toBeVisible();
    await press("Skip");
    await expect(heading("Get back anything you copied")).toBeVisible();
    // Here the shortcut opens the practice clipboard, not the real one.
    computer.pressClipsShortcut();
    const practice = setup.locator("[data-sample-clipboard=open]");
    await expect(practice).toBeVisible();
    await setup.keyboard.press("Enter");
    await expect(practice).toHaveCount(0);
    await expect(setup.locator("[data-try-done=true]")).toBeVisible();
    await press("Continue");
    await expect(heading("Get back anything you copied")).toBeHidden();
    // An account's features decide whether Dictation and Activity follow.
    const skip = setup.getByRole("button", { name: "Skip", exact: true });
    const end = heading("You're set");
    await expect(async () => {
      if (await skip.isVisible()) {
        await skip.click();
      }
      await expect(end).toBeVisible({ timeout: STEP_CHANGE_MS });
    }).toPass({ timeout: LAST_STEPS_MS });
    // Settings and setup share the same native title.
    await press("Open settings");
    await expect.poll(() => setup.isClosed()).toBe(true);
  });

  // The first opening makes the window, so it is looked for only then.
  let window =
    await test.step("Clips opens with the shortcut and starts with one click", async () => {
      // It may be open already; the shortcut would hide it.
      if (!shown().includes(CLIPS_TITLE)) {
        computer.pressClipsShortcut();
      }
      await expect.poll(shown).toContain(CLIPS_TITLE);
      const opened = await app.clips();
      const start = opened.getByRole("button", { name: "Start copying" });
      await start.click();
      await expect(start).toBeHidden();
      computer.copy(CLAUSE);
      await expect(clips(opened)).toHaveCount(1);
      await expect(clips(opened).first()).toContainText(CLAUSE);
      computer.pressClipsShortcut();
      await expect.poll(shown).not.toContain(CLIPS_TITLE);
      return opened;
    });

  // Check each kind of write independently. A later clipboard capture or
  // group change would save both history and groups again.
  await test.step("Settings saves group moves by drag, arrow and menu", async () => {
    await exerciseGroupOrder(await app.settings());
    await app.kill();
    await app.start();
    window = await app.clips();
    await expect.poll(shown).toContain(CLIPS_TITLE);
    await expect(
      window.locator("[data-clipboard-groups-scroller] [data-group-chip]"),
    ).toHaveText(FINAL_ORDER);
  });

  await test.step("both copies made elsewhere appear, newest first", async () => {
    await expect(clips(window)).toHaveCount(1);
    computer.copy(ADDRESS);
    await expect(clips(window)).toHaveCount(2);
    await expect(clips(window).nth(0)).toContainText(ADDRESS);
    await expect(clips(window).nth(1)).toContainText(CLAUSE);
  });

  await test.step("the older one is found and copied back", async () => {
    await window
      .getByPlaceholder("Search clipboard history")
      .fill("returns the keys");
    await expect(clips(window)).toHaveCount(1);
    await clips(window)
      .filter({ hasText: CLAUSE })
      .getByRole("button", { name: "Copy item 1" })
      .click();
    await expect.poll(() => computer.clipboard()).toBe(CLAUSE);
  });

  await test.step("history survives a crash, and its files do not give the texts away", async () => {
    await app.kill();
    const files = await app.storedFiles();
    const names = files.map(({ file }) => path.basename(file));
    expect(names).toContain("clipboard-history.json.head.enc");
    expect(holding(files, CLAUSE)).toEqual([]);
    expect(holding(files, ADDRESS)).toEqual([]);

    await app.start();
    window = await app.clips();
    // Started by hand, the app shows Clips by itself.
    await expect.poll(shown).toContain(CLIPS_TITLE);
    await expect(clips(window)).toHaveCount(2);
    await expect(clips(window).filter({ hasText: CLAUSE })).toHaveCount(1);
    await expect(
      window.getByRole("status", {
        name: /^Encrypted storage is unavailable/u,
      }),
    ).toHaveCount(0);
  });

  await test.step("a copy hides the window and the shortcut brings it back", async () => {
    await clips(window)
      .filter({ hasText: ADDRESS })
      .getByRole("button", { name: /^Copy item/u })
      .click();
    await expect.poll(() => computer.clipboard()).toBe(ADDRESS);
    await expect.poll(shown).not.toContain(CLIPS_TITLE);
    computer.pressClipsShortcut();
    await expect.poll(shown).toContain(CLIPS_TITLE);
    await clips(window)
      .filter({ hasText: CLAUSE })
      .getByRole("button", { name: /^Copy item/u })
      .click();
    await expect.poll(() => computer.clipboard()).toBe(CLAUSE);
  });
});
