import { randomUUID } from "node:crypto";

import { matterAgendaHeading } from "../helpers/matter-page";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

test("a link to a Knowledge page that is gone says so and leads on", async ({
  page,
}) => {
  await page.goto("/knowledge/workflows", { waitUntil: "commit" });

  const main = page.getByRole("main");
  await expect(
    main.getByText("This page is not available", { exact: true }),
  ).toBeVisible(ready);
  await main.getByRole("link", { name: "Go to matters" }).click();
  await expect(page).toHaveURL(/\/workspaces$/u, ready);
});

test("a link to a matter page that is gone opens the matter", async ({
  page,
  request,
}, testInfo) => {
  const workspace = await createTestWorkspace(request, "unknown-page");
  try {
    await page.goto(
      `/workspaces/${workspace.id}/workflows?run=${randomUUID()}`,
      { waitUntil: "commit" },
    );
    await expect(matterAgendaHeading(page)).toBeVisible(ready);
    const { pathname } = new URL(page.url());
    expect(pathname.startsWith(`/workspaces/${workspace.id}`)).toBe(true);
    expect(pathname).not.toContain("workflows");
  } finally {
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
  }
});

// Changed once so that the repeat job takes this spec.
