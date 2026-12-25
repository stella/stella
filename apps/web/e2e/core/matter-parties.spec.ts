import { panic } from "better-result";

import { apiGet, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type Parties = ApiOk<"v1/workspaces/:workspaceId/contacts", "get">;
type Contact = ApiOk<"v1/contacts/:contactId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const OPPONENT = "Brookfield Tiles";
const WITNESS = "Harbour Survey Office";

test(
  "a party joins a matter once after a lost reply, shows on its contact and leaves again",
  { tag: CORE_WORKFLOW.matterParties },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "party-dispute");
    const createContact = async (displayName: string) => {
      const { id } = await apiWrite(request, {
        method: "put",
        path: "v1/contacts",
        body: {
          type: "organization",
          displayName,
          organizationName: displayName,
        },
      });
      return id;
    };
    const opponentId = await createContact(OPPONENT);
    const witnessId = await createContact(WITNESS);
    await apiWrite(request, {
      method: "put",
      path: "v1/workspaces/:workspaceId/contacts",
      params: { workspaceId: matter.id },
      body: { contactId: witnessId, role: "witness" },
    });
    const partiesPath = `/workspaces/${matter.id}/contacts`;
    const parties = async () => {
      const { contacts } = await apiGet<Parties>(request, partiesPath);
      return contacts.map(({ contact, role }) => [
        contact?.displayName ?? panic("A party has no contact"),
        role,
      ]);
    };

    const row = (name: string) =>
      page
        .getByRole("listitem")
        .filter({
          has: page.getByRole("button", { name: "Remove party", exact: true }),
        })
        .filter({ hasText: name });
    const openMatterInfo = async () => {
      await page
        .getByRole("button", { name: "Matter info", exact: true })
        .click(ready);
      await expect(row(WITNESS)).toContainText("Witness", ready);
    };
    const matterPage = `/workspaces/${matter.id}/${matter.viewId}`;
    await page.goto(matterPage, { waitUntil: "commit" });
    await openMatterInfo();

    await page
      .getByRole("button", { name: "Add party", exact: true })
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "Add party" });
    await dialog
      .getByRole("combobox", { name: "Search contacts…" })
      .fill(OPPONENT, ready);
    await page.getByRole("option").filter({ hasText: OPPONENT }).click(ready);
    await dialog.getByRole("combobox", { name: "Role" }).click(ready);
    await page
      .getByRole("option", { name: "Opposing party", exact: true })
      .click(ready);

    // The API saves the party, and its reply gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === `/v1${partiesPath}`,
      async (route) => {
        if (replyLost || route.request().method() !== "PUT") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    const add = dialog.getByRole("button", { name: "Add party", exact: true });
    await add.click(ready);
    await expect(
      page.getByRole("heading", { name: /^Network error\./u }),
    ).toBeVisible(ready);
    await expect(dialog, "the choice stays for another try").toContainText(
      OPPONENT,
    );
    await add.click(ready);
    await expect(
      page.getByRole("heading", { name: "Party added", exact: true }),
    ).toBeVisible(ready);
    await expect(dialog).toBeHidden(ready);
    await expect(
      row(OPPONENT),
      "the party stands in the chosen role",
    ).toContainText("Opposing party", ready);
    const bothParties = [
      [WITNESS, "witness"],
      [OPPONENT, "opposing_party"],
    ];
    expect(await parties(), "the repeated party is stored once").toEqual(
      bothParties,
    );

    await page.reload({ waitUntil: "commit" });
    await openMatterInfo();
    await expect(row(OPPONENT)).toHaveCount(1);
    await expect(row(OPPONENT)).toContainText("Opposing party");
    expect(await parties()).toEqual(bothParties);

    // Whoever opens the contact sees the matter and the side it stands on.
    const matterOnContact = page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ hasText: matter.name });
    await page.goto(`/contacts/${opponentId}`, { waitUntil: "commit" });
    await expect(matterOnContact).toContainText("Opposing party", ready);

    await page.goto(matterPage, { waitUntil: "commit" });
    await openMatterInfo();
    await row(OPPONENT)
      .getByRole("button", { name: "Remove party", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", {
        name: `Remove ${OPPONENT} from the matter's parties?`,
      })
      .getByRole("button", { name: "Remove party", exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", { name: "Party removed", exact: true }),
    ).toBeVisible(ready);
    await expect(row(OPPONENT)).toHaveCount(0, ready);
    await expect(row(WITNESS)).toBeVisible();
    expect(await parties(), "only the removed party is gone").toEqual([
      [WITNESS, "witness"],
    ]);

    await page.reload({ waitUntil: "commit" });
    await openMatterInfo();
    await expect(row(OPPONENT)).toHaveCount(0);
    expect(await parties()).toEqual([[WITNESS, "witness"]]);
    const contact = await apiGet<Contact>(request, `/contacts/${opponentId}`);
    expect(contact.displayName, "the contact itself stays").toBe(OPPONENT);
    expect(contact.partyMatters).toEqual([]);
  },
);
