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
import {
  CORRESPONDENCE_SMOKE_SUBJECT,
  createTestCorrespondence,
} from "../helpers/correspondence";
import { readOrganizationSession } from "../helpers/member-test";
import { test as ownOrganizationTest } from "../helpers/own-organization-test";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import { waitForStableGeometry } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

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

const expectBarsAlike = async (page: Page, paths: readonly string[]) => {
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
};

for (const locale of ["en", "ar"] as const) {
  ownOrganizationTest(
    `an invoice's back bar is as high as the top bar (${locale})`,
    async ({ baseURL, context, page, request }) => {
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
      const profile = await request.post(
        `${E2E_API_ORIGIN}/api/auth/update-user`,
        {
          data: { locale },
          headers: { origin: new URL(url).origin },
        },
      );
      expect(profile.ok(), await profile.text()).toBe(true);
      await setPresentationPrefs({
        context,
        url,
        patch: { visitorLocale: locale },
      });

      await expectBarsAlike(page, [
        `/workspaces/${matter.id}/invoices/new`,
        `/workspaces/${matter.id}/invoices/${invoice.id}`,
      ]);
    },
  );
}

// Only the shared user's smoke matter can be given a message. Its language
// stays as it is: other tests run as the same user.
test("the way back to all messages aligns with the subject on phone and desktop", async ({
  page,
  request,
}) => {
  const { session, user } = await readOrganizationSession(request);
  const matter = await createTestWorkspace(request, "route-smoke");
  try {
    const messageId = await createTestCorrespondence(matter.id, {
      email: user.email,
      organizationId: session.activeOrganizationId,
    });
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.goto(`/workspaces/${matter.id}/correspondence/${messageId}`, {
        waitUntil: "commit",
      });
      const back = page.getByRole("link", {
        name: "All messages",
        exact: true,
      });
      const subject = page.getByRole("heading", {
        name: CORRESPONDENCE_SMOKE_SUBJECT,
        level: 1,
      });
      await expect(back).toBeVisible(ready);
      await expect(subject).toBeVisible(ready);
      await waitForStableGeometry(page, [back, subject]);
      const linkBox = await back.boundingBox();
      const subjectBox = await subject.boundingBox();
      if (!linkBox || !subjectBox) {
        throw new Error("Missing message link or subject");
      }
      expect(linkBox.x).toBe(subjectBox.x);
      expect(linkBox.y + linkBox.height).toBeLessThanOrEqual(subjectBox.y);
      expect(subjectBox.x + subjectBox.width).toBeLessThanOrEqual(
        viewport.width,
      );
      await back.click();
      const listed = page.getByRole("link", {
        name: CORRESPONDENCE_SMOKE_SUBJECT,
      });
      await expect(listed).toBeVisible(ready);
      await expect(listed).toHaveAttribute(
        "href",
        `/workspaces/${matter.id}/correspondence/${messageId}`,
      );
    }
  } finally {
    await deleteTestWorkspace(request, matter.id);
  }
});
