import type { Locator } from "@playwright/test";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiError, respond } from "../helpers/route-mock";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const SIZES = [
  { height: 900, width: 1440 },
  { height: 844, width: 390 },
] as const;

/** Each page draws the workspace frame itself, for members and visitors. */
const PAGES = [
  { name: "the legal database", path: "/law" },
  {
    name: "a published tool",
    path: "/knowledge/tools/contract-review-anthropic",
  },
] as const;

/** Whether the first letter and the middle of `element` are on top. */
const isOnTop = async (element: Locator) =>
  await element.evaluate((node) => {
    const { bottom, left, top, width } = node.getBoundingClientRect();
    const letters = document.createRange();
    letters.selectNodeContents(node);
    const start = letters.getBoundingClientRect();
    return [
      { x: left + width / 2, y: (top + bottom) / 2 },
      { x: start.left + 2, y: start.top + 8 },
    ].every(({ x, y }) => node.contains(document.elementFromPoint(x, y)));
  });

/** From the bottom of the header that stands before `notice` to its top. */
const distanceToTopBar = (notice: Element) => {
  // In document order.
  const inOrder = [...document.querySelectorAll("header, [role=alert]")];
  const topBar = inOrder
    .slice(0, inOrder.indexOf(notice))
    .findLast((element) => element.matches("header"));
  return topBar === undefined
    ? null
    : notice.getBoundingClientRect().top -
        topBar.getBoundingClientRect().bottom;
};

for (const { name, path } of PAGES) {
  test(`a notice on ${name} stands below its top bar with nothing over it`, async ({
    browserErrors,
    page,
  }) => {
    browserErrors.expectCaptured(/Failed to load resource:.*401/u);
    // A development server logs the refused read some seconds after the notice
    // shows, and only while the sidebar that reads it is on screen.
    let logged: Promise<unknown> = Promise.resolve();
    if (EXPECTS_DEV_RUNTIME) {
      browserErrors.expectCaptured(/Please sign in again/u);
      logged = page.waitForEvent("console", {
        ...ready,
        predicate: (message) => message.text().includes("Please sign in again"),
      });
    }
    await page.setViewportSize(SIZES[0]);
    await page.route("**/v1/workspaces/navigation**", async (route) => {
      await respond(
        route,
        apiError(401, {
          code: "permission_denied",
          message: "Please sign in again",
        }),
      );
    });
    await page.goto(path, { waitUntil: "domcontentloaded" });
    const notice = page.getByRole("alert").filter({
      hasText: messages.session.expiredDescription,
    });
    await expect(notice).toHaveCount(1, ready);
    const sentence = notice.getByText(messages.session.expiredDescription);
    const signIn = notice.getByRole("button", {
      exact: true,
      name: messages.session.signIn,
    });

    await logged;
    for (const size of SIZES) {
      await page.setViewportSize(size);
      const at = `${size.width} px`;
      await expect
        .poll(async () => await isOnTop(signIn), { message: `button, ${at}` })
        .toBe(true);
      await expect
        .poll(async () => await isOnTop(sentence), {
          message: `sentence, ${at}`,
        })
        .toBe(true);
      await expect
        .poll(async () => await notice.evaluate(distanceToTopBar), {
          message: `below the top bar, ${at}`,
        })
        .toBeCloseTo(0, 0);
    }
  });
}
