import { Temporal } from "@stll/time";

import { apiGet, apiPut } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { signInToFeatureOrganization } from "../helpers/feature-organization";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const SIGNED = "The lease was signed.";
const LEAKED = "The roof of the hall leaked.";
const LEFT = "The tenant left the hall.";

/** The day as the picker names it to a person. */
const DAY_NAME = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
/** The day as the timeline prints it. */
const DAY_SHOWN = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

const epochOf = (day: Temporal.PlainDate) =>
  day.toZonedDateTime("UTC").epochMilliseconds;

test(
  "a timeline puts an event where its corrected day belongs, also when the reply was lost",
  { tag: CORE_WORKFLOW.listDates },
  async ({ page }, testInfo) => {
    const api = await signInToFeatureOrganization(
      new URL(e2eEnv.webOrigin).origin,
    );
    try {
      const matter = await createTestWorkspace(api, "list-dates");
      try {
        // One past month, so every day stands on the page the picker opens.
        const month = Temporal.Now.plainDateISO("UTC")
          .with({ day: 1 })
          .subtract({ months: 1 });
        const dayOf = (day: number) => month.with({ day });
        const { id: listId } = await apiPut<
          ApiOk<"v1/lists/:workspaceId", "put">
        >(api, `/lists/${matter.id}`, {
          name: "How the lease ended",
          purpose: "timeline",
        });
        for (const [name, day] of [
          [SIGNED, 5],
          [LEAKED, 12],
          [LEFT, 19],
        ] as const) {
          await apiPut(api, `/tasks/${matter.id}`, {
            name,
            listId,
            listItemType: "event",
            occurredOn: { date: dayOf(day).toString(), precision: "day" },
          });
        }

        const { cookies } = await api.storageState();
        await page.context().clearCookies();
        await page.context().addCookies(cookies);
        await page.goto(`/workspaces/${matter.id}/lists?list=${listId}`, {
          waitUntil: "commit",
        });
        const events = page.getByRole("main").getByRole("listitem");
        await expect(events).toContainText([SIGNED, LEAKED, LEFT], ready);

        const leaked = events.filter({ hasText: LEAKED });
        const shownDay = (day: number) =>
          leaked.getByRole("button", {
            name: DAY_SHOWN.format(epochOf(dayOf(day))),
            exact: true,
          });
        const correct = async (from: number, to: number) => {
          await shownDay(from).click(ready);
          await page
            .getByRole("dialog", { name: "Date picker", exact: true })
            .getByRole("gridcell", {
              name: DAY_NAME.format(epochOf(dayOf(to))),
              exact: true,
            })
            .click(ready);
        };

        // The API stores the first correction, and its reply gets lost.
        let replyLost = false;
        await page.route(
          ({ pathname }) =>
            pathname.replace(/\/$/u, "") === `/v1/lists/${matter.id}/items`,
          async (route) => {
            if (replyLost || route.request().method() !== "PATCH") {
              await route.fallback();
              return;
            }
            replyLost = true;
            const saved = await route.fetch(ready);
            expect(saved.ok()).toBe(true);
            await route.abort("connectionreset");
          },
        );
        await correct(12, 26);
        await expect.poll(() => replyLost, ready).toBe(true);
        await expect(
          page.getByRole("heading", {
            name: "The date could not be saved",
            exact: true,
          }),
          "the person hears that the reply is missing",
        ).toBeVisible(ready);
        await page.reload({ waitUntil: "commit" });
        await expect(
          events,
          "the timeline follows the corrected day",
        ).toContainText([SIGNED, LEFT, LEAKED], ready);
        await expect(shownDay(26)).toBeVisible(ready);

        // The next correction moves the event without a reload.
        await correct(26, 2);
        await expect(events).toContainText([LEAKED, SIGNED, LEFT], ready);
        await expect(shownDay(2)).toBeVisible(ready);
        await page.reload({ waitUntil: "commit" });
        await expect(events).toContainText([LEAKED, SIGNED, LEFT], ready);

        const stored = await apiGet<
          ApiOk<"v1/lists/:workspaceId/:listId/items", "get">
        >(api, `/lists/${matter.id}/${listId}/items?order=date`);
        expect(
          stored.items.map(({ name, factDetails }) => ({
            name,
            occurredOn: factDetails?.occurredOn,
            precision: factDetails?.occurredOnPrecision,
          })),
        ).toEqual(
          [
            { name: LEAKED, day: 2 },
            { name: SIGNED, day: 5 },
            { name: LEFT, day: 19 },
          ].map(({ name, day }) => ({
            name,
            occurredOn: dayOf(day).toString(),
            precision: "day",
          })),
        );
      } finally {
        await deleteTestWorkspace(api, matter.id, {
          leave: { page, testInfo },
        });
      }
    } finally {
      await api.dispose();
    }
  },
);
