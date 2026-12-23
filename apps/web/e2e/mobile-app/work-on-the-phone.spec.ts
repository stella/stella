import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";
import * as v from "valibot";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { androidApp } from "./android-app";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const TEST_TIMEOUT_MS = 720_000;
const TASK = "Call the court registry";
const OFFLINE_TASK = "Send the signed lease";
const TIMER = "Reading the lease";

const lastCodeSchema = v.object({ otp: v.string() });
const timersSchema = v.object({
  items: v.array(
    v.object({
      description: v.nullable(v.string()),
      matterId: v.nullable(v.string()),
      state: v.string(),
    }),
  ),
});

/** The newest sign-in code sent to `email`, as the mailbox would show it. */
const readLastCode = async (request: APIRequestContext, email: string) => {
  const response = await request.get(
    `${E2E_API_ORIGIN}/dev-public/last-otp?email=${encodeURIComponent(email)}`,
  );
  return v.parse(lastCodeSchema, await response.json()).otp;
};

const upcomingTask = (page: Page, name: string) =>
  page
    .locator("section")
    .filter({
      has: page.getByRole("heading", { name: "Upcoming agenda", exact: true }),
    })
    .getByRole("button", { name, exact: true });

test("work entered on an Android phone reaches the web once", async ({
  ownOrganization,
  page,
  request,
}, testInfo) => {
  // timeout: the first start waits for the app's whole development bundle.
  test.setTimeout(TEST_TIMEOUT_MS);
  const { email } = ownOrganization;
  await nameSignedInUser(ownOrganization.api, "Robin Vale");
  const matter = await createTestWorkspace(request, "office-lease");
  const phone = androidApp(
    process.env["ANDROID_SERIAL"] ?? panic("ANDROID_SERIAL names the emulator"),
  );
  const describeTask = async (name: string) => {
    await phone.press('label="New task"');
    await phone.fill('editable=true label="Task name"', name);
    await phone.pressText(matter.name);
  };

  try {
    await test.step("sign in with an emailed code", async () => {
      const earlierCode = await readLastCode(request, email);
      await phone.start('label="Continue with email"');
      await phone.press('label="Continue with email"');
      await phone.fill("editable=true", email);
      await phone.press('role=button label="Continue"');
      await expect
        .poll(async () => await readLastCode(request, email), ready)
        .not.toBe(earlierCode);
      await phone.gone('role=button label="Continue"');
      await phone.fill("editable=true", await readLastCode(request, email));
      await phone.press('role=button label="Allow"');
      await phone.see('label="Tasks"');
    });

    await test.step("add a task", async () => {
      await phone.press('label="Tasks"');
      await describeTask(TASK);
      await phone.press('role=button label="Add"');
      await phone.gone('label="Task name"');
      await phone.seeText(TASK);
    });

    await test.step("start a timer on the matter", async () => {
      await phone.press('label="More"');
      await phone.press('role=button label="Timers"');
      await phone.press('label="Start a timer"');
      await phone.fill('editable=true label="What are you working on?"', TIMER);
      await phone.pressText(matter.name);
      await phone.press('role=button label="Start"');
      await phone.seeText(TIMER);
    });

    await test.step("add a task offline, then back online", async () => {
      // A start from nothing also shows that the sign-in is kept.
      await phone.start('label="Tasks"');
      await phone.press('label="Tasks"');
      await describeTask(OFFLINE_TASK);
      await phone.goOffline();
      await phone.press('role=button label="Add"');
      await phone.seeText("The task could not be added. Try again.");
      await phone.goOnline();
      await phone.press('role=button label="Add"');
      await phone.gone('label="Task name"');
      await phone.seeText(OFFLINE_TASK);
    });

    await test.step("the web shows each task once", async () => {
      await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      for (const name of [TASK, OFFLINE_TASK]) {
        await expect(upcomingTask(page, name)).toHaveCount(1, ready);
      }
    });

    await test.step("the timer counts on its matter", async () => {
      const { items } = v.parse(
        timersSchema,
        await apiGet(request, "/time-timers?limit=10"),
      );
      expect(items, "The timer counts on its matter").toEqual([
        { description: TIMER, matterId: matter.id, state: "running" },
      ]);
    });
  } finally {
    await phone.keepEvidence(testInfo);
  }
});
