import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { apiJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

// Rename-with-suggestion on a persisted thread: the breadcrumb title opens the
// inline editor, the wand fetches a suggestion into the draft, and a commit
// propagates to every surface that shows the title. The mock AI model's
// suggestion text is not asserted literally (the background titling on
// thread creation draws from the same mock, so the two can coincide); the
// deterministic assertion is the committed title's propagation.
test(
  "breadcrumb rename with suggestion propagates to the chat history",
  { tag: CORE_WORKFLOW.chat },
  async ({ page }) => {
    // A route is ready when its UI is ready, not when every cold Vite resource
    // has fired the browser load event. Commit the document, then synchronize
    // on the composer below.
    await page.goto("/chat", { waitUntil: "commit" });

    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await composer.click();
    await composer.pressSequentially(
      "Draft a mutual NDA for a software vendor.",
    );
    await page.getByRole("button", { name: "Send message" }).click();

    // Sending from /chat navigates to the freshly created thread.
    await expect(page).toHaveURL(
      /\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );
    const threadPath = new URL(page.url()).pathname;
    // "Copy" only renders under an assistant message with non-empty text, so
    // its presence pins the reply as painted (and the thread as persisted)
    // before the rename below.
    const transcript = page.getByRole("log");
    await expect(transcript.getByRole("button", { name: "Copy" })).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    // The current chat's title, the trail's current page, doubles as the
    // rename affordance: clicking it swaps the label for the inline editor.
    // The caret beside it ("Switch chat") opens the chat switcher instead, so
    // target the title by its place in the current page, not as the trail's
    // last button.
    const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
    const currentCrumb = breadcrumb.locator('[aria-current="page"]');
    const switcher = currentCrumb.getByRole("button", { name: "Switch chat" });
    await expect(switcher).toBeVisible();
    await currentCrumb.getByRole("button").first().click();
    const renameInput = breadcrumb.getByRole("textbox");
    await expect(renameInput).toBeVisible();

    // Intercept the suggestion read so the assertion proves that its exact
    // response reached the draft. This also keeps keyboard focus coverage
    // deterministic regardless of mock-model output.
    const suggestedTitle = "Suggested title from the e2e endpoint";
    await page.route("**/chat/threads/*/title/suggest*", async (route) => {
      await respond(
        route,
        apiJson("v1/chat/threads/:threadId/title/suggest", "post", {
          title: suggestedTitle,
          ranOn: { target: "cloud" },
        }),
      );
    });
    const wand = breadcrumb.getByRole("button", { name: "Suggest a title" });
    await expect(wand).toBeEnabled();
    // The suggestion follows the visible field even for a very short title.
    const checkTitleGap = async () => {
      const end = await renameInput.evaluate(
        (field) => field.getBoundingClientRect().right,
      );
      const start = await wand.evaluate(
        (button) => button.getBoundingClientRect().left,
      );
      expect(start - end).toBeGreaterThanOrEqual(4);
      expect(start - end).toBeLessThanOrEqual(8);
    };
    await renameInput.fill("Hi");
    const shortWidth = await renameInput.evaluate(
      (field) => field.getBoundingClientRect().width,
    );
    await renameInput.fill("Title");
    expect(
      await renameInput.evaluate(
        (field) => field.getBoundingClientRect().width,
      ),
    ).toBeGreaterThan(shortWidth);
    await checkTitleGap();
    await renameInput.press("Tab");
    await expect(wand).toBeFocused();
    await wand.press("Enter");
    await expect(
      breadcrumb.getByRole("button", { name: "Suggesting a title…" }),
    ).toHaveCount(0, { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
    await expect(wand).toBeEnabled({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(renameInput).toHaveValue(suggestedTitle);
    await checkTitleGap();

    // Commit a deterministic title on top of the suggestion so the
    // propagation assertions below cannot depend on mock-model output.
    const committedTitle = "Renamed by the e2e wand spec";
    await renameInput.fill(committedTitle);
    // Tabbing onto the wand keeps the editor open; tabbing past it commits.
    await renameInput.press("Tab");
    await expect(wand).toBeFocused();
    await expect(renameInput).toHaveValue(committedTitle);
    await wand.press("Tab");

    // Breadcrumb reflects the committed title (the editor is gone).
    await expect(breadcrumb.getByRole("textbox")).toHaveCount(0);
    await expect(
      breadcrumb.getByRole("button", { name: committedTitle }),
    ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });

    // The history page lists this exact thread under the new title. The chat
    // header reaches it through the switcher's All chats. Persistent test
    // data may contain duplicate titles, so target the thread's href.
    await switcher.click();
    await page.getByRole("option", { name: "All chats" }).click();
    await expect(page).toHaveURL(/\/chat\/history$/u, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    const currentThreadLink = page.locator(
      `[data-slot="list"] a[href="${threadPath}"]`,
    );
    await expect(currentThreadLink).toContainText(committedTitle, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const row = page
      .getByRole("listitem")
      .filter({ has: page.locator(`a[href="${threadPath}"]`) });
    await expect(
      row.getByRole("button", { name: "Suggest a title" }),
    ).toHaveCount(0);
    const menu = row.getByRole("button", { name: "Actions" });
    await menu.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "Suggest a title" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect
      .poll(async () => {
        const saved = await apiGet<
          ApiOk<"v1/chat/threads/:threadId/title", "get">
        >(
          page.request,
          `/chat/threads/${threadPath.slice("/chat/".length)}/title`,
        );
        return saved.title;
      })
      .toBe(committedTitle);
  },
);
