import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { getUiLocaleDirection, UI_LOCALES } from "@stll/locales";
import {
  findCoveredWords,
  findSetupFaults,
} from "@stll/ui/setup-screen-checks";

import { messagesIn } from "./messages";
import { answerJson, openTaskPane } from "./task-pane";

/** The narrowest pane Outlook opens, where a long translation shows first. */
const WIDTH = 320;

const EMAIL = {
  body: "Can we accept a cap of 100% of annual fees?",
  id: "message-1",
  kind: "received",
  subject: "Supply agreement: the liability cap",
} as const;
const MATTERS = {
  workspaces: [
    {
      client: null,
      color: null,
      id: "0190a1b2-0000-7000-8000-000000000001",
      lastActivityAt: null,
      name: "Supply agreement",
      reference: null,
    },
  ],
};

/** The words and controls that reach past the pane's sides. */
const outsideThePane = async (page: Page): Promise<string[]> =>
  await page.evaluate(() =>
    [...document.querySelectorAll("button, a, p, h1, h2, li, span")]
      .filter((element) => {
        const { left, right, width } = element.getBoundingClientRect();
        return width > 1 && (left < -1 || right > window.innerWidth + 1);
      })
      .map((element) => element.textContent),
  );

for (const locale of UI_LOCALES) {
  const words = messagesIn(locale).outlook;

  test(`the sign-in fits the narrowest pane in ${locale}`, async ({ page }) => {
    await openTaskPane(page, {
      dialogs: "supported",
      language: locale,
      start: "later",
      width: WIDTH,
    });
    await expect(
      page.getByRole("heading", { level: 1, name: words.signInTitle }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      getUiLocaleDirection(locale),
    );
    const pane = page.locator("body");
    await expect.poll(async () => await findSetupFaults(pane)).toEqual([]);
    await expect.poll(async () => await findCoveredWords(pane)).toEqual([]);
    // Some systems draw letters a little wider: a line that only just fits
    // here would wrap there, and its taller piece would cover the next.
    await page.addStyleTag({
      content: "[data-setup-scene] { letter-spacing: 0.02em }",
    });
    expect(await findCoveredWords(pane)).toEqual([]);
  });

  test(`an email and its matter fit the narrowest pane in ${locale}`, async ({
    page,
  }) => {
    await openTaskPane(page, {
      dialogs: "supported",
      language: locale,
      session: {
        answer: async (route) => {
          await answerJson(route, MATTERS);
        },
        messages: [EMAIL],
      },
      start: "later",
      width: WIDTH,
    });
    const file = page.getByRole("button", { exact: true, name: words.file });
    await expect(file).toBeVisible();
    await expect(page.getByText(words.suggestedMatter)).toBeVisible();
    await expect(
      page
        .getByRole("listitem")
        .filter({ has: page.getByRole("heading", { level: 1 }) })
        .getByText(words.answersUse),
    ).toBeVisible();
    expect(await outsideThePane(page)).toEqual([]);
    // A hint of two lines would open the pane with a taller box.
    const hintLines = await page
      .getByRole("textbox", { name: words.askLabel })
      .evaluate((box) => {
        const { lineHeight, paddingBottom, paddingTop } = getComputedStyle(box);
        const padding =
          Number.parseFloat(paddingTop) + Number.parseFloat(paddingBottom);
        return Math.round(
          (box.scrollHeight - padding) / Number.parseFloat(lineHeight),
        );
      });
    expect(hintLines).toBe(1);

    await page.getByRole("button", { name: words.moreActions }).click();
    await expect(
      page.getByRole("menuitem", { name: words.signOut }),
    ).toBeVisible();
    expect(await outsideThePane(page)).toEqual([]);
  });

  test(`a drafted date stays on one line in ${locale}`, async ({ page }) => {
    await openTaskPane(page, {
      dialogs: "supported",
      language: locale,
      session: {
        answer: async (route, pathname) => {
          await answerJson(
            route,
            pathname.endsWith("/ai/draft-email")
              ? {
                  draft: "You will have it by 8 January.",
                  ranOn: { target: "cloud" },
                }
              : MATTERS,
          );
        },
        messages: [EMAIL],
      },
      start: "later",
      width: WIDTH,
    });
    await page.getByRole("button", { name: words.draftReply }).click();
    const date = page.locator("bdi", { hasText: /^8\sJanuary$/u });
    await expect(date).toBeVisible();
    const lines = await date.evaluate((node) => node.getClientRects().length);
    expect(lines).toBe(1);
    expect(await outsideThePane(page)).toEqual([]);
  });
}

test("a date with a word between its day and month stays on one line", async ({
  page,
}) => {
  // Polish leaves the date the least room beside the button.
  await openTaskPane(page, {
    dialogs: "supported",
    language: "pl",
    session: {
      answer: async (route, pathname) => {
        await answerJson(
          route,
          pathname.endsWith("/ai/draft-email")
            ? {
                draft: "You will have it by the 8th of January.",
                ranOn: { target: "cloud" },
              }
            : MATTERS,
        );
      },
      messages: [EMAIL],
    },
    start: "later",
    width: WIDTH,
  });
  await page
    .getByRole("button", { name: messagesIn("pl").outlook.draftReply })
    .click();
  const date = page.locator("bdi", { hasText: /^8th\sof\sJanuary$/u });
  await expect(date).toBeVisible();
  expect(await date.evaluate((node) => node.getClientRects().length)).toBe(1);
  expect(await outsideThePane(page)).toEqual([]);
});

test.describe("the sign-in window", () => {
  const { signInWindow } = messagesIn("cs");

  test.use({ locale: "cs-CZ" });

  test("hands the finished sign-in to the pane and keeps none of it", async ({
    page,
  }) => {
    await openTaskPane(page, {
      dialogs: "supported",
      start: "later",
      width: WIDTH,
    });
    const { origin } = new URL(page.url());
    await page.goto(
      `${origin}/auth/callback.html?code=code-1&state=state-1&iss=${encodeURIComponent("https://api.example.test")}`,
    );
    const root = page.locator("html");
    await expect(root).toHaveAttribute("data-told-the-pane", /code-1/u);
    const told: unknown = JSON.parse(
      (await root.getAttribute("data-told-the-pane")) ?? "null",
    );
    expect(told).toEqual({
      message: expect.stringContaining('"state":"state-1"'),
      options: { targetOrigin: origin },
    });
    expect(page.url()).toBe(`${origin}/auth/callback.html`);
  });

  test("speaks the browser's language", async ({ page }) => {
    await openTaskPane(page, {
      dialogs: "supported",
      start: "later",
      width: WIDTH,
    });
    await page.goto(new URL("/auth/start.html", page.url()).href);
    await expect(page.getByText(signInWindow.invalidLink)).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "cs");
    // It only passes the sign-in on, so it carries none of the pane's texts.
    const code = await page.evaluate(async () => {
      const files = [...document.scripts].map(({ src }) => src).filter(Boolean);
      return await Promise.all(
        files.map(
          async (file) =>
            await (
              await fetch(file, { signal: AbortSignal.timeout(10_000) })
            ).text(),
        ),
      );
    });
    expect(code.join("")).toContain(signInWindow.invalidLink);
    expect(code.join("")).not.toContain(messagesIn("cs").outlook.signInTitle);
  });
});
