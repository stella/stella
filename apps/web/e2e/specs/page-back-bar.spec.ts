// The e2e tsconfig is node-only; the measuring callback runs in the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";

import { E2E_API_ORIGIN } from "../helpers/api";
import {
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createIssuedInvoice,
  createSeller,
  setUpBilling,
} from "../helpers/billing";
import { createTestCorrespondence } from "../helpers/correspondence";
import { test } from "../helpers/own-organization-test";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;
const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const barHeights = async (page: Page) =>
  await page.evaluate(() => {
    // React keeps the loading view in the page, hidden, while it is replaced.
    const heightOf = (selector: string) =>
      [...document.querySelectorAll(selector)]
        .find((element) => element.checkVisibility())
        ?.getBoundingClientRect().height ?? null;
    return {
      back: heightOf('[data-slot="page-back-bar"]'),
      top: heightOf('[data-slot="workspace-shell-top-bar"] > header'),
    };
  });

for (const locale of ["en", "ar"] as const) {
  test(`a page's back bar is as high as the top bar (${locale})`, async ({
    baseURL,
    context,
    ownOrganization,
    page,
    request,
  }) => {
    const url = baseURL ?? "";
    await setUpBilling(request);
    await createSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "back-bar",
      clientId: client.id,
    });
    const time = await createApprovedTime(request, matter.id, {
      narrative: "Reviewed the supply agreement",
      durationMinutes: 60,
    });
    const invoice = await createIssuedInvoice(request, matter.id, [time.id]);
    const messageId = await createTestCorrespondence(
      matter.id,
      ownOrganization,
    );
    const profile = await request.post(
      `${E2E_API_ORIGIN}/api/auth/update-user`,
      { data: { locale }, headers: { origin: new URL(url).origin } },
    );
    expect(profile.ok(), await profile.text()).toBe(true);
    await setPresentationPrefs({
      context,
      url,
      patch: { visitorLocale: locale },
    });

    const paths = [
      `/workspaces/${matter.id}/invoices/new`,
      `/workspaces/${matter.id}/invoices/${invoice.id}`,
      `/workspaces/${matter.id}/correspondence/${messageId}`,
    ];
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      for (const path of paths) {
        const label = `${path} at ${String(viewport.width)}`;
        await page.goto(path, { waitUntil: "commit" });
        const bar = page.locator('[data-slot="page-back-bar"]:visible');
        // The loading view's bar, when it is still there to be measured.
        await expect(bar, label).toBeVisible(ready);
        const loading = await barHeights(page);
        await expect(bar.getByRole("link"), label).toBeVisible(ready);
        const loaded = await barHeights(page);
        expect(loaded.top, label).toBeGreaterThan(0);
        expect(loaded.back, label).toBe(loaded.top);
        expect(loading.back, label).toBe(loaded.back);
      }
    }
  });
}
