import { panic } from "better-result";
import { createHmac, randomUUID } from "node:crypto";

import { Temporal } from "@stll/time";

import {
  API_REQUEST_TIMEOUT_MS,
  apiGet,
  E2E_API_ORIGIN,
} from "../../helpers/api";
import { converse } from "../../helpers/chat-page";
import { e2eEnv } from "../../helpers/env";
import { test } from "../../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../../helpers/people";
import { expectRefused } from "../../helpers/refusal";
import type { ApiOk } from "../../helpers/route-mock";
import { expect } from "../../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../../helpers/wait-budgets";
import { CORE_WORKFLOW } from "../workflows";
import plans from "./usage-plans.json" with { type: "json" };

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const USAGE_PAGE = "/settings/organization/usage";
const SEATS = 2;

type ProviderEvent = { id: string; body: string };

/** Delivers an event the way the payment provider does: signed, no session. */
const deliver = async ({ id, body }: ProviderEvent, secret: string) => {
  const timestamp = Math.floor(
    Temporal.Now.instant().epochMilliseconds / 1000,
  ).toString();
  const signature = createHmac("sha256", secret)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  const response = await fetch(`${E2E_API_ORIGIN}/usage/hosted/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
    body,
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
  });
  return { status: response.status, body: await response.text() };
};

test(
  "an administrator sees what a chat used of the plan and when it ends, and a member does not",
  { tag: CORE_WORKFLOW.usageCounted },
  async ({
    browser,
    browserErrors,
    colleague: member,
    ownOrganization,
    page,
    request,
  }) => {
    const plan = plans.at(0) ?? panic("The journey has no usage plan");
    const secret =
      e2eEnv.usageProviderSecret ??
      panic("The payment provider's events need a secret");
    const readUsage = async () =>
      await apiGet<ApiOk<"v1/usage/entitlement", "get">>(
        request,
        "/usage/entitlement",
      );
    const readRemaining = async () => {
      const usage = await readUsage();
      return usage.entitlement === null
        ? panic("The organization has no plan")
        : usage.remainingUsageUnits;
    };

    await page.goto(USAGE_PAGE, { waitUntil: "commit" });
    await expect(page.getByText("No usage entitlement")).toBeVisible(ready);

    // The provider reports the new subscription.
    const today = Temporal.Now.instant();
    const subscription = {
      id: `subscription-${ownOrganization.organizationId}`,
      status: "active",
      account_ref: `account-${ownOrganization.organizationId}`,
      policy_ref: plan.hostedPolicyRef,
      quantity: SEATS,
      created_at: today.toString(),
      current_period_start: today.subtract({ hours: 24 }).toString(),
      current_period_end: today.add({ hours: 24 * 29 }).toString(),
      metadata: { organization_id: ownOrganization.organizationId },
    };
    const event = (type: string, change = {}): ProviderEvent => ({
      id: `event-${randomUUID()}`,
      body: JSON.stringify({ type, data: { ...subscription, ...change } }),
    });
    const created = event("entitlement.created");
    expect((await deliver(created, `${secret}-other`)).status).toBe(401);
    expect(await readUsage(), "a forged event brings no plan").toEqual({
      entitlement: null,
    });
    try {
      // The provider repeats a delivery and later confirms the same period.
      const updated = event("entitlement.updated");
      for (const [delivery, answer] of [
        [created, "Applied"],
        [created, "Already processed"],
        [updated, "Applied"],
      ] as const) {
        expect(await deliver(delivery, secret)).toEqual({
          status: 200,
          body: JSON.stringify({ message: answer }),
        });
      }
      const allowance = plan.monthlyUsageUnits * SEATS;
      expect(await readRemaining(), "the period is granted once").toBe(
        allowance,
      );

      const balance = (units: number) =>
        page.getByText(`${units} units available`, { exact: true });
      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByText(plan.displayName, { exact: true }),
      ).toBeVisible(ready);
      await expect(balance(allowance)).toBeVisible(ready);

      await converse(page, ["What does a notice period protect?"]);
      await expect
        .poll(readRemaining, { ...ready, message: "the chat uses the plan" })
        .toBeLessThan(allowance);

      // Naming the chat is charged on its own, so a charge may land between the
      // page's read and this one; a page that counts wrong never agrees.
      await expect(async () => {
        await page.goto(USAGE_PAGE, { waitUntil: "commit" });
        await expect(page.getByText(/ units available$/u)).toBeVisible();
        const remaining = await readRemaining();
        await expect(
          balance(remaining),
          "the page counts what the chat used",
        ).toBeVisible();
        const used = Math.round(((allowance - remaining) / allowance) * 100);
        await expect(page.getByText(`${used}%`, { exact: true })).toBeVisible();
      }).toPass(ready);
      const settled = await readRemaining();
      await page.reload({ waitUntil: "commit" });
      await expect(balance(settled)).toBeVisible(ready);

      const colleague = await openBrowserOf({
        api: member.api,
        browser,
        browserErrors,
      });
      try {
        await colleague.page.goto(USAGE_PAGE, { waitUntil: "commit" });
        await colleague.page.waitForURL("**/settings/account/profile", ready);
        await expect(
          colleague.page.getByRole("link", { name: "Plan and usage" }),
        ).toBeHidden();
      } finally {
        await colleague.close();
      }
      expectRefused({
        call: "the plan read by a member",
        answer: await apiAnswer(member.api, {
          method: "GET",
          path: "/usage/entitlement",
        }),
        status: 403,
        hides: [plan.displayName],
      });
    } finally {
      // The administrator cancels at the provider, which reports it. An
      // organization whose plan renews cannot be deleted.
      await deliver(
        event("entitlement.updated", { cancel_at_period_end: true }),
        secret,
      );
    }
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByText(/^Ends on /u),
      "the page says that the plan ends",
    ).toBeVisible(ready);
  },
);
