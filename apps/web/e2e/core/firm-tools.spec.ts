import { panic } from "better-result";

import { apiGet, apiPut } from "../helpers/api";
import { createBilledClient, enrolInBilling } from "../helpers/billing";
import { loseFirstReply } from "../helpers/lost-reply";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, type ApiCall } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const BILLING_DRAFTS = "/organization-settings/billing-drafts";
const OTHER_CLIENT = "Kestrel Holdings";
// Two registries a new organization starts without: neither is its country's.
const KEPT_TOOL = "ARES";
const MISTAKEN_TOOL = "Brønnøysundregistrene";

test(
  "an admin sets AI billing drafts, one client's billing format and the built-in tools",
  { tag: CORE_WORKFLOW.firmTools },
  async ({ colleague, ownOrganization, page, request }) => {
    const secondAdmin = await ownOrganization.addMember("co-admin", "admin");
    // Each person turns billing on for themselves.
    await enrolInBilling(request);
    await enrolInBilling(secondAdmin);
    await enrolInBilling(colleague.api);
    const client = await createBilledClient(request);
    const other = await apiPut<{ id: string }>(request, "/contacts", {
      type: "organization",
      displayName: OTHER_CLIENT,
      organizationName: OTHER_CLIENT,
    });
    const readDrafts = async (clientId: string, reader = request) =>
      await apiGet<ApiOk<"v1/organization-settings/billing-drafts", "get">>(
        reader,
        `${BILLING_DRAFTS}?clientId=${clientId}`,
      );
    const storedDrafts = async (clientId: string, reader = request) => {
      const { mode, timeBillingFormat } = await readDrafts(clientId, reader);
      return { mode, timeBillingFormat };
    };
    expect(await storedDrafts(client.id)).toEqual({
      mode: "enabled",
      timeBillingFormat: "categories",
    });

    // The switch is saved, but the page never hears of it: it reads the
    // settings again and shows what is stored.
    const switched = await loseFirstReply(page, {
      method: "POST",
      path: `/v1${BILLING_DRAFTS}`,
    });
    await page.goto("/settings/organization/models", { waitUntil: "commit" });
    const draftSettings = page.getByRole("button", {
      name: /^Draft invoices with AI (On|Off)$/u,
    });
    await draftSettings.click(ready);
    const drafts = page.getByRole("switch", {
      exact: true,
      name: "Write drafts with AI",
    });
    await expect(drafts).toBeChecked(ready);
    await drafts.click(ready);
    await expect(drafts, "the page shows that drafts are off").not.toBeChecked(
      ready,
    );
    expect(switched, "the switch is sent once").toHaveLength(1);
    await closeNotice(
      page,
      page.getByRole("heading", {
        exact: true,
        name: "Network error. Please check your internet connection and try again.",
      }),
      ready,
    );
    // The next tries go through, each on top of the one before.
    for (const checked of [true, false]) {
      await drafts.click(ready);
      await expect(drafts).toBeChecked({ checked, ...ready });
      await expect(drafts).toBeEnabled(ready);
      expect((await storedDrafts(client.id, secondAdmin)).mode).toBe(
        checked ? "enabled" : "disabled",
      );
    }

    const ledes = page.getByRole("switch", {
      exact: true,
      name: "Electronic billing (LEDES)",
    });
    const chooseClient = async (name: string) => {
      const owner = page.getByRole("combobox", { name: /^Guideline files: /u });
      await owner.click(ready);
      await page
        .getByRole("combobox", { exact: true, name: "Search contacts…" })
        .fill(name, ready);
      await page.getByRole("option", { name }).click(ready);
      await expect(owner).toHaveAccessibleName(
        `Guideline files: ${name}`,
        ready,
      );
      await expect(ledes).toBeVisible(ready);
    };
    await chooseClient(client.displayName);
    await expect(ledes).not.toBeChecked();
    await ledes.click(ready);
    await expect(ledes).toBeChecked(ready);
    await expect(ledes).toBeEnabled(ready);

    await page.reload({ waitUntil: "commit" });
    await draftSettings.click(ready);
    await expect(drafts).not.toBeChecked(ready);
    await chooseClient(client.displayName);
    await expect(ledes).toBeChecked(ready);
    await chooseClient(OTHER_CLIENT);
    await expect(ledes, "the other client keeps its format").not.toBeChecked(
      ready,
    );
    expect(await storedDrafts(client.id, secondAdmin)).toEqual({
      mode: "disabled",
      timeBillingFormat: "ledes",
    });
    expect(await storedDrafts(other.id, secondAdmin)).toEqual({
      mode: "disabled",
      timeBillingFormat: "categories",
    });

    const nativeTools = async (reader = request) =>
      (
        await apiGet<ApiOk<"v1/mcp/connectors", "get">>(
          reader,
          "/mcp/connectors",
        )
      ).nativeTools;
    const toolSlug = async (name: string) =>
      (await nativeTools()).find(({ displayName }) => displayName === name)
        ?.slug ?? panic(`${name} is not listed`);
    const toolsOn = async (reader = request) => {
      const tools = await nativeTools(reader);
      return tools
        .filter(({ enabled }) => enabled)
        .map(({ displayName }) => displayName)
        .toSorted();
    };
    const before = await toolsOn();
    expect(before).not.toContain(KEPT_TOOL);
    expect(before).not.toContain(MISTAKEN_TOOL);
    await page.goto("/settings/organization/tools", { waitUntil: "commit" });
    const tool = (name: string) =>
      page.getByRole("switch", { exact: true, name });
    const turn = async (name: string, checked: boolean) => {
      await tool(name).click(ready);
      await expect(tool(name)).toBeChecked({ checked, ...ready });
      await expect(tool(name)).toBeEnabled(ready);
    };
    const otherCountries = page.getByRole("button", {
      name: /^[0-9]+ more in other countries$/u,
    });
    await otherCountries.click(ready);
    await turn(KEPT_TOOL, true);
    await turn(MISTAKEN_TOOL, true);
    await turn(MISTAKEN_TOOL, false);

    await page.reload({ waitUntil: "commit" });
    await expect(
      tool(KEPT_TOOL),
      "the tool turned on first stays on",
    ).toBeChecked(ready);
    await expect(tool(KEPT_TOOL)).toBeVisible(ready);
    await otherCountries.click(ready);
    await expect(tool(MISTAKEN_TOOL)).toBeVisible(ready);
    await expect(tool(MISTAKEN_TOOL)).not.toBeChecked();
    expect(await toolsOn(colleague.api)).toEqual(
      [...before, KEPT_TOOL].toSorted(),
    );
    expect(await toolsOn()).toContain(KEPT_TOOL);

    // A colleague who is no admin changes none of it.
    const attempts: (ApiCall & { call: string })[] = [
      {
        call: "the billing drafts a member switches",
        method: "POST",
        path: BILLING_DRAFTS,
        data: {
          expectedUpdatedAt: (await readDrafts(client.id)).updatedAt,
          mode: "enabled",
        },
      },
      {
        call: "the built-in tool a member switches",
        method: "PATCH",
        path: `/mcp/native-tools/${await toolSlug(KEPT_TOOL)}`,
        data: { enabled: false },
      },
    ];
    for (const { call, ...attempt } of attempts) {
      expectRefused({
        call,
        answer: await apiAnswer(colleague.api, attempt),
        status: 403,
      });
    }

    // The old connections address leads to SharePoint. This installation
    // offers none: the page says so and names who can change it.
    await page.goto("/settings/organization/connections", {
      waitUntil: "commit",
    });
    await expect(
      page.getByText(
        "SharePoint and OneDrive are not set up for this installation. Ask whoever runs it to set them up.",
        { exact: true },
      ),
    ).toBeVisible(ready);
    expect(await toolsOn(), "the tools are as the admin left them").toEqual(
      [...before, KEPT_TOOL].toSorted(),
    );
    expect(
      await storedDrafts(client.id),
      "the billing drafts are as the admin left them",
    ).toEqual({ mode: "disabled", timeBillingFormat: "ledes" });
  },
);
