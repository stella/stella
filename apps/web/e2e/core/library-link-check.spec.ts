import { panic } from "better-result";
import * as v from "valibot";

import { apiGet } from "../helpers/api";
import { loseFirstReply } from "../helpers/lost-reply";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

type LibraryWorks = ApiOk<"v1/library/works", "get">;
type LibraryEdition = ApiOk<"v1/library/editions/:editionId", "get">;
type SectionCitations = ApiOk<
  "v1/library/editions/:editionId/sections/:sectionId/citations",
  "get"
>;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const importReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const INSPECT = "/v1/library/imports/inspect";
const COMMIT = "/v1/library/imports/commit";
const BOOK_TITLE = "Notes on the synthetic procedure act";
/** The seeded act 998/2024: its § 3 came into force on 1 July 2023. */
const ACT = "https://www.e-sbirka.cz/eli/cz/sb/2024/998";
const DAY_BEFORE = "2023-06-30";
const FIRST_DAY = "2023-07-01";
const BOOK = [
  "---",
  `title: ${BOOK_TITLE}`,
  `law-as-of: ${DAY_BEFORE}`,
  "---",
  "",
  "# Filing",
  "",
  `The court decides within sixty days, see [§ 2 odst. 1](${ACT}#par_2-odst_1).`,
  "",
  `A party may file electronically, see [§ 3](${ACT}#par_3).`,
  "",
  `An appeal is said to follow [§ 9](${ACT}#par_9).`,
].join("\n");

const committedImport = v.object({ workId: v.string(), editionId: v.string() });

test(
  "a book's links are checked for the day of its law before it is imported",
  { tag: CORE_WORKFLOW.libraryLinkCheck },
  async ({ page, request }) => {
    const chooseBook = async () => {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", ready),
        page
          .getByRole("button", { name: "Choose files", exact: true })
          .click(ready),
      ]);
      await chooser.setFiles({
        name: "synthetic-procedure-act.md",
        mimeType: "text/markdown",
        buffer: Buffer.from(BOOK, "utf-8"),
      });
    };
    const storedBooks = async () =>
      (await apiGet<LibraryWorks>(request, "/library/works")).items.length;

    // The first check never answers; choosing the book again repeats it.
    const checks = await loseFirstReply(page, {
      method: "POST",
      path: INSPECT,
    });
    await page.goto("/knowledge/library", { waitUntil: "commit" });
    await chooseBook();
    // The notice closes on its own.
    await expect(
      page.locator('[data-slot="toast-title"]').filter({
        hasText:
          "Network error. Please check your internet connection and try again.",
      }),
      "the person learns that the check failed",
    ).toBeVisible(ready);
    expect(checks).toHaveLength(1);
    await chooseBook();

    const dialog = page.getByRole("dialog", {
      name: "Import 1 file into Library",
    });
    const unconfirmed = (text: string) =>
      dialog.getByRole("listitem").filter({ hasText: text });
    await expect(
      dialog.getByText("Links: 3. Found: 1. Not found: 2. Not checked: 0."),
      "the links are checked for the day the book states",
    ).toBeVisible(ready);
    for (const { line, text } of [
      { line: 10, text: "§ 3" },
      { line: 12, text: "§ 9" },
    ]) {
      await expect(unconfirmed(text)).toContainText(
        `Line ${String(line)}`,
        ready,
      );
      await expect(unconfirmed(text)).toContainText(
        "The act has no such provision",
        ready,
      );
    }

    // One day later the act has the provision, so the same link is found.
    await dialog.getByRole("button", { name: /^Legal state/u }).click(ready);
    const calendar = page.getByRole("dialog", {
      name: "Date picker",
      exact: true,
    });
    await calendar
      .getByRole("button", { name: "Next month", exact: true })
      .click(ready);
    await calendar
      .getByRole("gridcell", { name: /July 1, 2023/u })
      .click(ready);
    await expect(
      dialog.getByText("Links: 3. Found: 2. Not found: 1. Not checked: 0."),
      "another day checks the links again",
    ).toBeVisible(ready);
    await expect(unconfirmed("§ 9")).toBeVisible(ready);
    await expect(unconfirmed("§ 3")).toHaveCount(0);
    expect(await storedBooks(), "a check stores nothing").toBe(0);

    const [answer] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") === COMMIT,
        ready,
      ),
      dialog
        .getByRole("button", { name: "Import 1 file", exact: true })
        .click(ready),
    ]);
    expect(answer.ok()).toBe(true);
    const { workId, editionId } = v.parse(committedImport, await answer.json());
    await expect(dialog).toBeHidden(ready);

    const readEdition = async () =>
      await apiGet<LibraryEdition>(request, `/library/editions/${editionId}`);
    await expect
      .poll(
        async () => (await readEdition()).revision?.parseStatus,
        importReady,
      )
      .toBe("ready");
    const edition = await readEdition();
    const section =
      edition.sections.find(({ title }) => title.includes("Filing")) ??
      panic("The imported book has no section");

    // In the book, a found link opens the act; the other one stays text.
    const book = `/knowledge/library/${workId}/${editionId}?section=${section.id}`;
    await page.goto(book, { waitUntil: "commit" });
    await expect(page.getByText("An appeal is said to follow")).toBeVisible(
      ready,
    );
    await page.reload({ waitUntil: "commit" });
    const actLinks = page.locator("a[data-library-citation]");
    await expect(
      actLinks.filter({ hasText: "§ 3" }),
      "the found link leads to the act",
    ).toHaveAttribute("href", /998-2024-sb-synthetic-procedure-act/u, ready);
    await expect(actLinks.filter({ hasText: "§ 9" })).toHaveCount(0);

    const { occurrences } = await apiGet<SectionCitations>(
      request,
      `/library/editions/${editionId}/sections/${section.id}/citations`,
    );
    const versionOf = (text: string) =>
      occurrences.find(({ rawText }) => rawText === text)?.statuteTarget
        ?.versionValidFrom ?? null;
    expect(versionOf("§ 3"), "the link keeps the act's text of that day").toBe(
      FIRST_DAY,
    );
    expect(versionOf("§ 9")).toBeNull();
    expect(await storedBooks()).toBe(1);
  },
);
