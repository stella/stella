import { panic } from "better-result";

import { apiGet, apiPut } from "../helpers/api";
import { createBilledClient } from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const CLIENT = "Pila Horní Lhota s.r.o.";
const IMPORTED = [CLIENT, "Kovárna Rokytnice s.r.o.", "Lom Žulová s.r.o."];
const FILE = [
  "type,display_name,organization_name",
  ...IMPORTED.map((name) => `organization,${name},${name}`),
].join("\n");

test(
  "an import is undone and done again, and deleting its contacts together keeps the client of a matter",
  { tag: CORE_WORKFLOW.contactsInBulk },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    // Somebody the firm already knew, whom neither removal may touch.
    const { displayName: known } = await createBilledClient(request);
    const readContacts = async () =>
      (await apiGet<ApiOk<"v1/contacts", "get">>(request, "/contacts")).items;
    const storedNames = async () =>
      (await readContacts()).map(({ displayName }) => displayName).toSorted();
    const undo = page.getByRole("button", {
      name: "Undo import (3)",
      exact: true,
    });
    const importFile = async () => {
      await page.goto("/contacts/import", { waitUntil: "commit" });
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", ready),
        page
          .getByRole("button", { name: /Drop your contacts file here/u })
          .click(ready),
      ]);
      await chooser.setFiles({
        name: "clients.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(FILE, "utf-8"),
      });
      await page
        .getByRole("button", { name: "Review import", exact: true })
        .click(ready);
      await expect(
        page.getByText("3 contacts are ready. No errors.", { exact: true }),
      ).toBeVisible(ready);
      await page
        .getByRole("button", { name: "Import 3 contacts", exact: true })
        .click(ready);
      await expect(undo).toBeVisible(ready);
    };

    // 1. The wrong moment: the import is taken back as a whole.
    await importFile();
    expect(await storedNames()).toEqual([known, ...IMPORTED].toSorted());
    await undo.click(ready);
    await page
      .getByRole("alertdialog", { name: "Undo this import?", exact: true })
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);
    await expect(
      page.getByText("Undo removed 3 contacts created by this import.", {
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(
      page.getByText("Removed by undo", { exact: true }),
    ).toHaveCount(IMPORTED.length);
    expect(
      await storedNames(),
      "the undo removes every contact the import created and no other",
    ).toEqual([known]);

    // 2. The same file goes in again later, and one contact becomes a client.
    await importFile();
    const client =
      (await readContacts()).find(
        ({ displayName }) => displayName === CLIENT,
      ) ?? panic("The second import did not create the client");
    await apiPut(request, "/workspaces", {
      name: "Sawmill lease",
      clientId: client.id,
    });

    // 3. All three are deleted together; the client stays, still selected.
    await page.goto("/contacts", { waitUntil: "commit" });
    const choice = (name: string) =>
      page.getByRole("checkbox", { name: `Select ${name}`, exact: true });
    for (const name of IMPORTED) {
      await choice(name).click(ready);
    }
    await page
      .getByRole("button", { name: "Delete 3 contacts", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", { name: "Delete 3 contacts", exact: true })
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);
    await expect(
      page.getByText("Contacts not removed: 1", { exact: true }),
      "the client of a matter is refused and counted",
    ).toBeVisible(ready);
    await expect(choice(CLIENT)).toBeChecked(ready);

    await page.reload({ waitUntil: "commit" });
    for (const name of [CLIENT, known]) {
      await expect(choice(name)).toBeVisible(ready);
    }
    for (const name of IMPORTED.filter((imported) => imported !== CLIENT)) {
      await expect(choice(name)).toHaveCount(0);
    }
    expect(await storedNames()).toEqual([CLIENT, known].toSorted());
  },
);
