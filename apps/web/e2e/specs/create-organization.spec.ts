import { randomUUID } from "node:crypto";

import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "../helpers/api";
import {
  deleteTestOrganization,
  readOrganizations,
} from "../helpers/organization";
import { test as base } from "../helpers/own-organization-test";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { expect } from "../helpers/test";
import {
  activateOrganization,
  openOrganizationMenu,
} from "../helpers/two-organizations-test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

// The owner's account cannot be removed while it still owns the second
// organization. Find it even when the browser never received its id.
const test = base.extend<{ creationName: string }>({
  creationName: [
    async ({ ownOrganization }, runFixture) => {
      const name = `Linden ${randomUUID().slice(0, 8)}`;
      const { api, organizationId } = ownOrganization;
      try {
        await runFixture(name);
      } finally {
        const created = (await readOrganizations(api)).filter(
          (org) => org.name === name,
        );
        for (const { id } of created) {
          await activateOrganization(api, id);
          try {
            await deleteTestOrganization(api, id);
          } finally {
            await activateOrganization(api, organizationId);
          }
        }
      }
    },
    { timeout: 240_000 },
  ],
  // Close the page before switching to the created organization for cleanup.
  storageState: async (
    { ownOrganization, creationName: _creationName },
    runFixture,
  ) => {
    await runFixture(await ownOrganization.api.storageState());
  },
});

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});

test("Enter and a retry after a lost reply create one organization on a phone", async ({
  creationName,
  ownOrganization,
  page,
  browserErrors,
}) => {
  if (EXPECTS_DEV_RUNTIME) {
    browserErrors.expectCaptured(
      /Network error\. Please check your internet connection and try again\./u,
    );
  }
  const keys: (string | undefined)[] = [];
  const release = Promise.withResolvers<undefined>();
  await page.route(
    (url) =>
      url.origin === E2E_API_ORIGIN &&
      url.pathname.replace(/\/$/u, "") === "/v1/organizations",
    async (route) => {
      const request = route.request();
      if (request.method() !== "POST") {
        await route.continue();
        return;
      }
      keys.push(request.headers()["idempotency-key"]);
      if (keys.length > 1) {
        await route.continue();
        return;
      }
      try {
        const response = await route.fetch({ timeout: API_REQUEST_TIMEOUT_MS });
        expect(response.ok()).toBe(true);
        await release.promise;
      } finally {
        // The write reached the server but the browser lost the reply.
        await route.abort("connectionreset");
      }
    },
  );

  try {
    await page.goto("/contacts", { waitUntil: "commit" });
    await openOrganizationMenu(page, ownOrganization.email);
    await page.getByRole("menuitem", { name: "New organization" }).click(ready);
    const dialog = page.getByRole("dialog", { name: "New organization" });
    const field = dialog.getByRole("textbox", { name: "Organization name" });
    const bar = dialog.locator('[data-slot="decision-bar"]');
    const buttons = bar.getByRole("button");
    const submit = bar.locator('button[type="submit"]');
    const cancel = bar.getByRole("button", { name: "Cancel" });
    await field.fill(creationName);
    await expect(bar).toHaveAttribute("data-layout", "stack");
    await expect(buttons).toHaveText(["Create organization", "Cancel"]);
    await field.press("Enter");
    await expect.poll(() => keys.length, ready).toBe(1);
    await expect(submit).toBeDisabled();
    await submit.focus();
    await page.keyboard.press("Enter");
    await expect(cancel).toBeDisabled();
    await cancel.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(cancel).toBeFocused();
    expect(keys).toHaveLength(1);
    release.resolve(undefined);

    await expect(buttons).toHaveText(
      ["Create organization", "Cancel", "Start over"],
      ready,
    );
    await expect(cancel).toBeFocused();
    await expect(bar).toHaveAttribute("data-layout", "stack");
    for (const button of await buttons.all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await expect(submit).toBeEnabled();
    const stored = async () =>
      (await readOrganizations(ownOrganization.api)).filter(
        (org) => org.name === creationName,
      );
    const beforeRetry = await stored();
    expect(beforeRetry).toHaveLength(1);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toBeTruthy();
    await submit.click();
    await expect(
      bar.getByRole("button", { name: "Switch organization" }),
    ).toBeVisible(ready);
    expect(await stored()).toEqual(beforeRetry);
    expect(keys).toEqual([keys[0], keys[0]]);
  } finally {
    release.resolve(undefined);
    await page.unrouteAll({ behavior: "wait" });
  }
});
