import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

import { answerJson, openTaskPane, selectMessage } from "./task-pane";

const CONTRACT = {
  body: "Can we accept a cap of 100% of annual fees?",
  id: "message-1",
  subject: "Supply agreement: the liability cap",
};
const LUNCH = {
  body: "Are you free at noon?",
  id: "message-2",
  subject: "Lunch on Thursday",
};
const NOTICE = /send this email's text to your organization's AI provider/u;
const MATTER_COUNT = 30;

const matterId = (index: number) =>
  `0190a1b2-0000-7000-8000-${String(index).padStart(12, "0")}`;

const MATTERS = {
  workspaces: Array.from({ length: MATTER_COUNT }, (_, index) => ({
    client: null,
    color: null,
    id: matterId(index),
    lastActivityAt: null,
    // The first one is what the contract's subject points to.
    name:
      index === 0 ? "Supply agreement" : `Matter ${String(index)} of thirty`,
    reference: null,
  })),
};

type OpenOptions = {
  answer?: (route: Route, pathname: string) => Promise<void>;
};

/** Opens the pane on the contract and lists every write it sends. */
const openMailPane = async (
  page: Page,
  {
    answer = async (route) => await answerJson(route, MATTERS),
  }: OpenOptions = {},
) => {
  const writes: string[] = [];
  await openTaskPane(page, {
    dialogs: "supported",
    session: {
      answer: async (route, pathname) => {
        if (route.request().method() !== "GET") {
          writes.push(pathname);
        }
        await answer(route, pathname);
      },
      messages: [CONTRACT, LUNCH],
    },
    start: "later",
    width: 360,
  });
  await expect(page.getByText(CONTRACT.subject)).toBeVisible();
  return writes;
};

const OPENINGS = {
  hover: async (page: Page) =>
    await page.getByRole("button", { name: "How answers are made" }).hover(),
  keyboard: async (page: Page) => {
    await page.getByRole("button", { name: "How answers are made" }).focus();
    await page.keyboard.press("Enter");
  },
  press: async (page: Page) =>
    await page.getByRole("button", { name: "How answers are made" }).click(),
} as const;

for (const [way, open] of Object.entries(OPENINGS)) {
  test(`the notice on how answers are made opens by ${way}`, async ({
    page,
  }) => {
    await openMailPane(page);
    await expect(page.getByText(NOTICE)).toHaveCount(0);
    await open(page);
    await expect(page.getByText(NOTICE)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText(NOTICE)).toHaveCount(0);
  });
}

test("the matters load again after a failure, and every one can be reached", async ({
  page,
}) => {
  let fails = true;
  await openMailPane(page, {
    answer: async (route) =>
      fails
        ? await answerJson(route, { message: "Unavailable" }, 400)
        : await answerJson(route, MATTERS),
  });
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(page.getByText("No matters matched")).toHaveCount(0);

  fails = false;
  await retry.click();
  await page.getByRole("button", { name: "Change" }).click();
  const matters = page.getByRole("button", { name: /^Matter \d+ of thirty/u });
  const last = page.getByRole("button", {
    name: `Matter ${String(MATTER_COUNT - 1)} of thirty`,
  });
  await expect(last).toHaveCount(0);

  const search = page.getByRole("searchbox", { name: "Search matters" });
  await search.fill(`matter ${String(MATTER_COUNT - 1)}`);
  await expect(last).toBeVisible();
  await search.fill("zeta");
  await expect(page.getByText("No matters matched")).toBeVisible();

  await search.fill("");
  await page.getByRole("button", { name: /^Show \d+ more$/u }).click();
  await expect(matters).toHaveCount(MATTER_COUNT - 1);
});

test("a press after Outlook moved on acts on neither email", async ({
  page,
}) => {
  const presses = ["File email", "Summarize", "Draft reply"];
  const writes = await openMailPane(page);
  for (const name of presses) {
    await selectMessage(page, CONTRACT.id, "heard");
    const button = page.getByRole("button", { exact: true, name });
    await expect(button).toBeVisible();
    await expect(page.getByText(CONTRACT.subject)).toBeVisible();

    await selectMessage(page, LUNCH.id, "unheard");
    await expect(page.getByText(CONTRACT.subject)).toBeVisible();
    await button.click();
    await expect(page.getByText(LUNCH.subject)).toBeVisible();
    await expect(page.getByText(/so nothing was done/u)).toBeVisible();
    await expect(page.getByText(CONTRACT.subject)).toHaveCount(0);
  }
  expect(writes).toEqual([]);
});

test("a draft for the former email never opens as a reply to the next", async ({
  page,
}) => {
  await openMailPane(page, {
    answer: async (route, pathname) =>
      await answerJson(
        route,
        pathname.endsWith("/ai/draft-email")
          ? { draft: "We accept the cap.", ranOn: { target: "cloud" } }
          : MATTERS,
      ),
  });
  const place = page.getByRole("button", { name: "Insert into reply" });
  await page.getByRole("button", { name: "Draft reply" }).click();
  await expect(place).toBeVisible();

  await selectMessage(page, LUNCH.id, "unheard");
  await place.click();
  await expect(page.getByText(LUNCH.subject)).toBeVisible();
  await expect(page.locator("html[data-replied-to]")).toHaveCount(0);

  await selectMessage(page, CONTRACT.id, "heard");
  await expect(page.getByText(/so nothing was done/u)).toHaveCount(0);
  await page.getByRole("button", { name: "Draft reply" }).click();
  await place.click();
  await expect(
    page.locator(`html[data-replied-to="${CONTRACT.id}"]`),
  ).toHaveCount(1);
});
