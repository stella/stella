import { readFile } from "node:fs/promises";

import { apiGet } from "../helpers/api";
import { loseFirstReply } from "../helpers/lost-reply";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const SETTINGS = "/settings/organization/dictation";
const CLIENT = "Kestrel Holdings";
const TERM = "force majeure";
const MISTAKE = "Kestral";

test(
  "a team's dictation words are kept once each and only the removed one goes",
  { tag: CORE_WORKFLOW.dictationWords },
  async ({ page, request }) => {
    const storedWords = async () => {
      const { items, total } = await apiGet<
        ApiOk<"v1/organization-settings/dictation-vocabulary", "get">
      >(request, "/organization-settings/dictation-vocabulary");
      expect(total).toBe(items.length);
      return items.map(({ term }) => term).toSorted();
    };
    const removeButton = (word: string) =>
      page.getByRole("button", { exact: true, name: `Remove ${word}` });
    const shows = async (words: readonly string[]) => {
      await expect(
        page.getByRole("button", { name: /^Remove /u }),
        `the page lists ${words.join(", ")}`,
      ).toHaveCount(words.length, ready);
      for (const word of words) {
        await expect(removeButton(word)).toBeVisible(ready);
      }
    };
    const field = page.getByRole("textbox", {
      exact: true,
      name: "Add a word or name",
    });
    const addButton = page.getByRole("button", { exact: true, name: "Add" });
    const add = async (word: string) => {
      await field.fill(word, ready);
      await addButton.click(ready);
      await expect(field).toHaveValue("", ready);
    };

    // The old address leads to the same page.
    await page.goto("/admin/dictation", { waitUntil: "commit" });
    await expect(page).toHaveURL((url) => url.pathname === SETTINGS, ready);

    // The first word is saved, but the page never hears of it: the word stays
    // in the field, and adding it again does not list it twice.
    const starts = await loseFirstReply(page, {
      method: "POST",
      path: "/v1/organization-settings/dictation-vocabulary",
    });
    await field.fill(CLIENT, ready);
    await addButton.click(ready);
    await expect.poll(storedWords, ready).toEqual([CLIENT]);
    await expect(addButton).toBeEnabled(ready);
    await expect(field).toHaveValue(CLIENT);
    await addButton.click(ready);
    await expect(field).toHaveValue("", ready);
    expect(starts).toHaveLength(2);
    await shows([CLIENT]);

    await add(MISTAKE);
    await add(TERM);
    await shows([CLIENT, MISTAKE, TERM]);
    await removeButton(MISTAKE).click(ready);
    await shows([CLIENT, TERM]);

    await page.reload({ waitUntil: "domcontentloaded" });
    await shows([CLIENT, TERM]);
    const [download] = await Promise.all([
      page.waitForEvent("download", ready),
      page
        .getByRole("button", { exact: true, name: "Export list" })
        .click(ready),
    ]);
    const exported = await readFile(await download.path(), "utf-8");
    expect(exported.trimEnd().split("\n").toSorted()).toEqual([CLIENT, TERM]);
    expect(await storedWords()).toEqual([CLIENT, TERM]);
  },
);
