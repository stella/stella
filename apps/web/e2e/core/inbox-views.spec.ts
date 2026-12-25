import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import { dragOnto } from "../helpers/drag";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const TASK = "File the reply to the claim";
const LIST = "Due soon";
const BOARD = "By status";

test(
  "views of the inbox are kept once under their names, in the order they were dragged to",
  { tag: CORE_WORKFLOW.inboxViews },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "claim");
    await apiPut(request, `/tasks/${matter.id}`, { name: TASK });
    const readViews = async () =>
      (
        await apiGet<ApiOk<"v1/entity-views", "get">>(request, "/entity-views")
      ).items.map(({ name, layout }) => ({ name, type: layout.type }));
    expect(await readViews()).toEqual([]);

    let replyLost = false;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === "/v1/entity-views",
      async (route) => {
        if (replyLost || route.request().method() !== "PUT") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await page.goto("/inbox", { waitUntil: "commit" });
    await expect(page.getByText(TASK, { exact: true }).first()).toBeVisible(
      ready,
    );
    const addView = async (layout: string) => {
      await page
        .getByRole("button", { name: "Add view", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", { name: `New ${layout}`, exact: true })
        .click(ready);
    };
    const nameView = async (name: string) => {
      const field = page.getByRole("textbox", { name: "Name", exact: true });
      await field.fill(name, ready);
      await field.press("Enter");
      await expect(
        page.getByRole("tab", { name, exact: true }),
      ).toHaveAttribute("aria-selected", "true", ready);
    };
    await addView("Table");
    await closeNotice(
      page,
      page.getByRole("heading", { name: /^Network error\./u }),
      ready,
    );
    await addView("Table");
    await nameView(LIST);
    await addView("Kanban");
    await nameView(BOARD);

    const tabs = page.getByRole("tab").filter({
      hasText: new RegExp(`^(?:${LIST}|${BOARD}|Table|Kanban)$`, "u"),
    });
    await expect(tabs, "the repeated view is one view").toHaveText(
      [LIST, BOARD],
      ready,
    );
    // The left edge of a tab stands for the place before it.
    await dragOnto(
      page,
      page.getByRole("tab", { name: BOARD, exact: true }),
      page.getByRole("tab", { name: LIST, exact: true }),
      { ...ready, position: { x: 2, y: 8 } },
    );
    const moved = "the views stand in their new order";
    await expect(tabs, moved).toHaveText([BOARD, LIST], ready);
    await page.reload({ waitUntil: "commit" });
    await expect(tabs, moved).toHaveText([BOARD, LIST], ready);
    await page.getByRole("tab", { name: LIST, exact: true }).click(ready);
    await expect(
      page.getByRole("row").filter({ hasText: TASK }),
      "the table lists the task of the inbox",
    ).toHaveCount(1, ready);
    expect(await readViews()).toEqual([
      { name: BOARD, type: "kanban" },
      { name: LIST, type: "table" },
    ]);
  },
);
