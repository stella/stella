import type { Page } from "@playwright/test";

import { apiGet, apiPut } from "../helpers/api";
import { connection } from "../helpers/connection";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const NOTE = "Call after the filing deadline";

/** Closes the tab the way a person does; what the browser asks is answered
 *  with "stay". */
const closeTab = async (page: Page) => {
  const asked = page.waitForEvent("dialog", ready).then(async (dialog) => {
    const type = dialog.type();
    await dialog.dismiss();
    return type;
  });
  const closed = page.waitForEvent("close", ready).then(() => "closed");
  // Only one of them comes; the other one's end is nobody's failure.
  const first = Promise.any([asked, closed]);
  await page.close({ runBeforeUnload: true });
  return await first;
};

test("closing the tab asks while a change waits for the connection", async ({
  page,
  request,
}) => {
  const { id } = await apiPut<{ id: string }>(request, "/contacts", {
    type: "person",
    firstName: "Marta",
    lastName: "Waiting",
    displayName: "Marta Waiting",
  });
  await page.goto(`/contacts/${id}`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Add a note" }).click(ready);
  const field = page.getByRole("textbox", { name: "Notes" });
  await field.fill(NOTE);
  await connection(page, "offline");
  await field.blur();
  await expect(field).toBeDisabled(ready);

  expect(await closeTab(page)).toBe("beforeunload");
  await expect(field).toHaveValue(NOTE);

  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.replace(/\/$/u, "") ===
        `/v1/contacts/${id}`,
    ready,
  );
  await connection(page, "online");
  expect((await saved).status()).toBe(200);
  await expect(field).toHaveCount(0, ready);
  const { notes } = await apiGet<{ notes: string | null }>(
    request,
    `/contacts/${id}`,
  );
  expect(notes).toBe(NOTE);

  expect(await closeTab(page)).toBe("closed");
});
