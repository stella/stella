import { apiGet, apiPut } from "../helpers/api";
import { createBilledClient } from "../helpers/billing";
import { loseFirstReply } from "../helpers/lost-reply";
import { test } from "../helpers/own-organization-test";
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
  async ({ browserErrors, colleague, ownOrganization, page, request }) => {
    const secondAdmin = await ownOrganization.addMember("co-admin", "admin");
    await apiPut(
      request,
      "/organization-settings/feature-enrolments/time-billing",
      {},
    );
    const client = await createBilledClient(request);
    const other = await apiPut<{ id: string }>(request, "/contacts", {
      type: "organization",
      displayName: OTHER_CLIENT,
      organizationName: OTHER_CLIENT,
    });
    const storedDrafts = async (clientId: string, reader = request) => {
      const { mode, timeBillingFormat } = await apiGet<
        ApiOk<"v1/organization-settings/billing-drafts", "get">
      >(reader, `${BILLING_DRAFTS}?clientId=${clientId}`);
      return { mode, timeBillingFormat };
    };
    expect(await storedDrafts(client.id)).toEqual({
      mode: "enabled",
      timeBillingFormat: "categories",
    });

    // The switch is saved, but the page never hears of it: it reads the
    // settings again and shows what is stored.
    await loseFirstReply(page, {
      method: "POST",
      path: `/v1${BILLING_DRAFTS}`,
    });
    await page.goto("/settings/organization/ai", { waitUntil: "commit" });
    const drafts = page.getByRole("switch", {
      exact: true,
      name: "AI billing drafts",
    });
    await expect(drafts).toBeChecked(ready);
    await drafts.click(ready);
    await expect(drafts, "the page shows that drafts are off").not.toBeChecked(
      ready,
    );

    const ledes = page.getByRole("switch", {
      exact: true,
      name: "Electronic billing (LEDES)",
    });
    const chooseClient = async (name: string) => {
      const picker = page.getByRole("combobox", {
        exact: true,
        name: "Search contacts…",
      });
      await picker.fill(name, ready);
      await page.getByRole("option", { name }).click(ready);
      await expect(ledes).toBeVisible(ready);
    };
    await chooseClient(client.displayName);
    await expect(ledes).not.toBeChecked();
    await ledes.click(ready);
    await expect(ledes).toBeChecked(ready);
    await expect(ledes).toBeEnabled(ready);

    await page.reload({ waitUntil: "commit" });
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

    const toolsOn = async (reader = request) => {
      const { nativeTools } = await apiGet<ApiOk<"v1/mcp/connectors", "get">>(
        reader,
        "/mcp/connectors",
      );
      return nativeTools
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
    await turn(KEPT_TOOL, true);
    await turn(MISTAKEN_TOOL, true);
    await turn(MISTAKEN_TOOL, false);

    await page.reload({ waitUntil: "commit" });
    await expect(
      tool(KEPT_TOOL),
      "the tool turned on first stays on",
    ).toBeChecked(ready);
    await expect(tool(MISTAKEN_TOOL)).not.toBeChecked();
    expect(await toolsOn(colleague.api)).toEqual(
      [...before, KEPT_TOOL].toSorted(),
    );
    expect(await toolsOn()).toContain(KEPT_TOOL);

    // This installation offers no SharePoint. Its answer to the page says so,
    // and the page names who can change it.
    browserErrors.expectCaptured(/status of 404 \(Not Found\)/u);
    await page.goto("/settings/organization/connections", {
      waitUntil: "commit",
    });
    await expect(
      page.getByText(
        "SharePoint and OneDrive are not set up for this installation. Ask whoever runs it to set them up.",
        { exact: true },
      ),
    ).toBeVisible(ready);
    expect(await toolsOn()).toContain(KEPT_TOOL);
    await storedDrafts(client.id);
  },
);
