import { apiGet } from "../helpers/api";
import { readEnrolledFeatures } from "../helpers/feature-enrolments";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const DISPLAY_NAME = "Ludmila Horáková";
const AUTHOR_NAME = "L. Horáková, advokátka";
const INITIALS = "LH";

test(
  "a person sets their name, initials and time zone, and turns a preview on for themselves alone",
  { tag: CORE_WORKFLOW.ownAccount },
  async ({ colleague, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "own-account", {
      memberUserIds: [colleague.userId],
    });
    const person = await readOrganizationSession(request);
    const field = (name: string) =>
      page.getByRole("textbox", { name, exact: true });
    const timeZone = page.getByLabel(/^Time zone: /u);
    const openProfile = async () => {
      await page.goto("/settings/account/profile", { waitUntil: "commit" });
    };
    /** Does something on the page and waits until its write was accepted. */
    const saved = async (
      { method, path }: { method: string; path: string },
      act: () => Promise<void>,
    ) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (answer) =>
            answer.request().method() === method &&
            new URL(answer.url()).pathname.replace(/\/$/u, "") === path,
          ready,
        ),
        act(),
      ]);
      expect(response.ok(), `${method} ${path}`).toBe(true);
    };
    const profileWrite = { method: "POST", path: "/api/auth/update-user" };

    // 1. The first save never reaches the server; the field keeps the name,
    // says so, and sends it again.
    await openProfile();
    await expect(field("Display name")).toHaveValue(person.user.name, ready);
    let lost = 0;
    await page.route(
      (url) => url.pathname.replace(/\/$/u, "") === profileWrite.path,
      async (route) => {
        if (lost > 0) {
          await route.fallback();
          return;
        }
        lost += 1;
        await route.abort("connectionreset");
      },
    );
    await field("Display name").fill(DISPLAY_NAME, ready);
    await field("Display name").press("Enter", ready);
    await expect(field("Display name")).toHaveAttribute(
      "aria-invalid",
      "true",
      ready,
    );
    await expect(field("Display name")).toHaveValue(DISPLAY_NAME);
    expect(lost).toBe(1);
    expect((await readOrganizationSession(request)).user.name).toBe(
      person.user.name,
    );
    await saved(
      profileWrite,
      async () => await field("Display name").press("Enter", ready),
    );
    await saved(profileWrite, async () => {
      await field("Name in Word").fill(AUTHOR_NAME, ready);
      await field("Name in Word").press("Enter", ready);
    });
    await saved(profileWrite, async () => {
      await field("Initials in Word").fill(INITIALS, ready);
      await field("Initials in Word").press("Enter", ready);
    });
    await expect(timeZone).toBeVisible(ready);
    await timeZone.click(ready);
    await page
      .getByRole("combobox", { name: "Search…", exact: true })
      .fill("Auckland", ready);
    await saved(
      profileWrite,
      async () =>
        await page
          .getByRole("option", { name: /^Pacific\/Auckland/u })
          .click(ready),
    );

    // The person comes back later, and a colleague looks for them.
    await openProfile();
    await expect(
      field("Display name"),
      "the profile shows the name that was saved",
    ).toHaveValue(DISPLAY_NAME, ready);
    await expect(field("Name in Word")).toHaveValue(AUTHOR_NAME);
    await expect(field("Initials in Word")).toHaveValue(INITIALS);
    await expect(
      timeZone,
      "the profile shows the time zone that was chosen",
    ).toHaveAccessibleName("Time zone: Pacific/Auckland", ready);
    expect((await readOrganizationSession(request)).user).toMatchObject({
      name: DISPLAY_NAME,
      preferredName: AUTHOR_NAME,
      wordEditShortcut: INITIALS,
      timezoneId: "Pacific/Auckland",
    });
    const candidates = await apiGet<
      ApiOk<"v1/workspaces/member-candidates", "get">
    >(colleague.api, "/workspaces/member-candidates");
    expect(
      candidates.members.find(({ userId }) => userId === person.user.id)?.name,
      "a colleague sees the new name",
    ).toBe(DISPLAY_NAME);

    // This deployment has no plans. A saved report link returns to Profile.
    for (const address of [
      "/settings/account/activity",
      "/settings/organization/activity",
    ]) {
      await page.goto(address, { waitUntil: "commit" });
      await expect(page).toHaveURL(/\/settings\/account\/profile$/u, ready);
      await expect(field("Display name")).toHaveValue(DISPLAY_NAME, ready);
      await expect(
        page.getByRole("link", { name: /^(?:Your )?AI use/u }),
      ).toHaveCount(0);
    }

    // 2. An older link to the desktop settings opens the connections.
    await page.goto("/settings/account/desktop", { waitUntil: "commit" });
    await expect(page).toHaveURL(/\/settings\/account\/connections$/u, ready);
    await expect(
      page.getByRole("heading", { name: "Connections", exact: true }),
    ).toBeVisible(ready);

    // The previews' old address leads to their place on the profile.
    await page.goto("/settings/account/beta", { waitUntil: "commit" });
    await expect(page).toHaveURL(/\/settings\/account\/profile#/u, ready);

    // 3. A preview is this person's alone, and goes away again.
    const preview = page.getByRole("switch", {
      name: "Time & Billing",
      exact: true,
    });
    const enrolmentPath =
      "/v1/organization-settings/feature-enrolments/time-billing";
    const invoices = async (api: typeof request) =>
      await apiAnswer(api, { method: "GET", path: `/invoices/${matter.id}` });
    const openPreviews = async () => {
      await page.goto("/settings/account/profile", { waitUntil: "commit" });
    };
    await openPreviews();
    await expect(preview).toBeVisible(ready);
    await expect(preview).not.toBeChecked();
    expectRefused({
      call: "GET the invoices before the preview",
      answer: await invoices(request),
      status: 404,
    });
    await saved(
      { method: "PUT", path: enrolmentPath },
      async () => await preview.click(ready),
    );
    await page.reload({ waitUntil: "commit" });
    await expect(
      preview,
      "the preview stays on for the person who turned it on",
    ).toBeChecked(ready);
    expect(await readEnrolledFeatures(request)).toEqual(["time-billing"]);
    expect((await invoices(request)).status).toBe(200);
    expect(await readEnrolledFeatures(colleague.api)).toEqual([]);
    expectRefused({
      call: "GET the invoices as a colleague without the preview",
      answer: await invoices(colleague.api),
      status: 404,
    });

    await saved(
      { method: "DELETE", path: enrolmentPath },
      async () => await preview.click(ready),
    );
    await page.reload({ waitUntil: "commit" });
    await expect(preview).toBeVisible(ready);
    await expect(preview, "the preview is off again").not.toBeChecked();
    expect(await readEnrolledFeatures(request)).toEqual([]);
    expectRefused({
      call: "GET the invoices after the preview",
      answer: await invoices(request),
      status: 404,
    });
  },
);
