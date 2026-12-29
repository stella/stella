import { readFile } from "node:fs/promises";

import { apiGet } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const WORDS_PATH = "/organization-settings/dictation-vocabulary";
const FIRST = "Quillfeather";
const IMPORTED = ["Brackenwold", "Tamsinford"] as const;

test(
  "an owner teaches the firm's dictation new words, takes the list away as a file and removes them",
  { tag: CORE_WORKFLOW.dictationWords },
  async ({ colleague, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const storedWords = async () => {
      const list = await apiGet<
        ApiOk<"v1/organization-settings/dictation-vocabulary", "get">
      >(request, WORDS_PATH);
      return list.items.map(({ term }) => term).toSorted();
    };
    const saved = async (
      method: "POST" | "DELETE",
      act: () => Promise<void>,
    ) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (answer) =>
            answer.request().method() === method &&
            new URL(answer.url()).pathname.replace(/\/$/u, "") ===
              `/v1${WORDS_PATH}`,
          ready,
        ),
        act(),
      ]);
      expect(response.ok()).toBe(true);
    };
    const word = (term: string) =>
      page.getByRole("checkbox", { name: `Select ${term}`, exact: true });
    const expectEmpty = async () => {
      await expect(
        page.getByRole("button", { name: "Team words", exact: true }),
      ).toBeVisible(ready);
      expect(await storedWords()).toEqual([]);
      await expect(
        page.getByRole("textbox", { name: "Add a word or name", exact: true }),
      ).toBeVisible(ready);
      await expect(
        page.getByRole("button", { name: "Add many", exact: true }),
      ).toBeEnabled(ready);
      await expect(
        page.getByRole("checkbox", { name: /^Select /u }),
      ).toHaveCount(0, ready);
      await expect(
        page.getByText("Add a word above, or add many from a list or a file.", {
          exact: true,
        }),
      ).toHaveCount(0, ready);
    };

    // 1. The empty vocabulary opens directly from its unnumbered row.
    await page.goto("/settings/organization/ai", { waitUntil: "commit" });
    const dictation = page.getByRole("link", { name: /^Dictation/u });
    await expect(dictation).toBeVisible(ready);
    await expect(dictation.locator('[data-slot="skeleton"]')).toHaveCount(
      0,
      ready,
    );
    await expect(dictation).toHaveAccessibleName("Dictation", ready);
    await dictation.click(ready);
    await expectEmpty();
    await page
      .getByRole("textbox", { name: "Add a word or name", exact: true })
      .fill(FIRST, ready);
    await saved(
      "POST",
      async () =>
        await page
          .getByRole("button", { name: "Add", exact: true })
          .click(ready),
    );
    await page.reload({ waitUntil: "commit" });
    await expect(
      word(FIRST),
      "the word is stored the way it was typed",
    ).toBeVisible(ready);

    // 2. A pasted list says what it holds before anything is stored.
    const sheet = page.getByRole("dialog", { name: "Add many", exact: true });
    const reviewList = async () => {
      await page
        .getByRole("button", { name: "Add many", exact: true })
        .click(ready);
      await sheet
        .getByRole("textbox", { name: "Words to add", exact: true })
        .fill(
          [FIRST, ...IMPORTED, IMPORTED[0].toLowerCase()].join("\n"),
          ready,
        );
      await sheet
        .getByRole("button", { name: "Review words", exact: true })
        .click(ready);
      await expect(
        sheet.getByText("1 already in the list", { exact: true }),
        "the review finds the word the list already holds",
      ).toBeVisible(ready);
      for (const line of ["2 new words", "1 repeated in this import"]) {
        await expect(sheet.getByText(line, { exact: true })).toBeVisible(ready);
      }
    };
    await reviewList();
    // The owner is called away: a review alone adds nothing.
    await page.reload({ waitUntil: "commit" });
    await expect(word(FIRST)).toBeVisible(ready);
    expect(await storedWords()).toEqual([FIRST]);
    await reviewList();
    await saved(
      "POST",
      async () =>
        await sheet
          .getByRole("button", { name: "Add 2 words", exact: true })
          .click(ready),
    );
    await expect(sheet).toHaveCount(0, ready);

    await page.reload({ waitUntil: "commit" });
    for (const term of [FIRST, ...IMPORTED]) {
      await expect(word(term)).toBeVisible(ready);
    }
    expect(await storedWords(), "each word is listed once").toEqual(
      [FIRST, ...IMPORTED].toSorted(),
    );

    // 3. The list leaves as a file with one word on each line.
    const [download] = await Promise.all([
      page.waitForEvent("download", ready),
      page
        .getByRole("button", { name: "Export list", exact: true })
        .click(ready),
    ]);
    expect(download.suggestedFilename()).toBe("dictation-words.txt");
    const lines = (await readFile(await download.path(), "utf-8"))
      .trimEnd()
      .split("\n");
    expect(lines.toSorted()).toEqual([FIRST, ...IMPORTED].toSorted());

    // 4. A member can neither read nor change the firm's words.
    for (const call of [
      { method: "GET", path: WORDS_PATH },
      { method: "POST", path: WORDS_PATH, data: { terms: ["Oakmere"] } },
    ] as const) {
      expectRefused({
        call: `${call.method} the dictation words`,
        answer: await apiAnswer(colleague.api, call),
        status: 403,
        hides: [FIRST],
      });
    }

    // 5. One word goes at once, the others together after a question.
    await saved(
      "DELETE",
      async () =>
        await page
          .getByRole("button", { name: `Remove ${FIRST}`, exact: true })
          .click(ready),
    );
    await page.reload({ waitUntil: "commit" });
    for (const term of IMPORTED) {
      await expect(word(term)).toBeVisible(ready);
    }
    await expect(
      word(FIRST),
      "the removed word stays away after a reload",
    ).toHaveCount(0);
    for (const term of IMPORTED) {
      await word(term).click(ready);
    }
    await page
      .getByRole("button", { name: "Remove 2 words", exact: true })
      .click(ready);
    const question = page.getByRole("alertdialog", {
      name: "Remove 2 words?",
      exact: true,
    });
    await question
      .getByRole("textbox", { name: "Type 2 to confirm" })
      .fill("2", ready);
    await saved(
      "DELETE",
      async () =>
        await question
          .getByRole("button", { name: "Delete", exact: true })
          .click(ready),
    );
    await page.reload({ waitUntil: "commit" });
    await expectEmpty();
  },
);
