import { panic } from "better-result";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost, apiStatus } from "../helpers/api";
import { createBilledClient } from "../helpers/billing";
import { newMatterButton } from "../helpers/new-matter-button";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

type WorkspaceList = ApiOk<"v1/workspaces", "get">;
type WorkspaceDetail = ApiOk<"v1/workspaces/:workspaceId", "get">;
type SearchResult = ApiOk<"v1/search", "post">;
type ContactDetail = ApiOk<"v1/contacts/:contactId", "get">;

const INITIAL_NAME = "Krivoklat property acquisition";
const EDITED_NAME = "Krivoklat estate acquisition";
const REFERENCE = "2026-KL-042";

const matterSearchBody = (query: string) => ({
  query,
  workspaceIds: [],
  types: ["matter"],
  kinds: [],
  editedByUserIds: [],
  mimeTypes: [],
});

test(
  "a matter moves from creation through edit, archive, restore and deletion",
  { tag: CORE_WORKFLOW.matterLifecycle },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const client = await createBilledClient(request);
    const neighbour = await createTestWorkspace(request, "Neighbouring farm");

    await page.goto("/workspaces", { waitUntil: "commit" });
    await newMatterButton(page).click(ready);

    const createDialog = page.getByRole("dialog", { name: "New matter" });
    await createDialog
      .getByRole("textbox", { name: "Matter name", exact: true })
      .fill(INITIAL_NAME);

    const clientPicker = createDialog.getByRole("combobox").first();
    await clientPicker.click(ready);
    await clientPicker.fill(client.displayName);
    await page
      .getByRole("option", { name: client.displayName })
      .first()
      .click(ready);

    // Double-clicking Create must still produce a single matter.
    const createButton = createDialog.getByRole("button", {
      name: "Create new matter",
      exact: true,
    });
    const [createdResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            "/v1/workspaces",
        ready,
      ),
      createButton.dblclick(ready),
    ]);
    expect(createdResponse.ok()).toBe(true);
    await page.waitForURL(/\/workspaces\/[^/]+/u, ready);

    const afterCreate = await apiGet<WorkspaceList>(request, "/workspaces");
    const matching = afterCreate.workspaces.filter(
      (workspace) => workspace.name === INITIAL_NAME,
    );
    expect(matching).toHaveLength(1);
    const matter = matching.at(0) ?? panic("The created matter was not saved");

    const readMatter = async () =>
      await apiGet<WorkspaceDetail>(request, `/workspaces/${matter.id}`);

    const initialStored = await readMatter();
    expect(initialStored).toMatchObject({
      id: matter.id,
      name: INITIAL_NAME,
      status: "active",
      client: { id: client.id, displayName: client.displayName },
    });

    const waitMatterUpdate = async () =>
      await page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/workspaces/${matter.id}`,
        ready,
      );

    // Edit matter name and reference number in Matter info.
    await page.getByRole("button", { name: "Matter info" }).click(ready);
    const nameInput = page.getByRole("textbox", { name: "Name", exact: true });
    await expect(nameInput).toHaveValue(INITIAL_NAME, ready);
    await nameInput.fill(EDITED_NAME);
    const [nameSaved] = await Promise.all([
      waitMatterUpdate(),
      nameInput.press("Enter"),
    ]);
    expect(nameSaved.ok()).toBe(true);

    const referenceInput = page.getByRole("textbox", {
      name: "Reference number",
      exact: true,
    });
    await expect(referenceInput).toBeEnabled(ready);
    await referenceInput.fill(REFERENCE);
    const [refSaved] = await Promise.all([
      waitMatterUpdate(),
      referenceInput.press("Enter"),
    ]);
    expect(refSaved.ok()).toBe(true);

    const updated = await readMatter();
    expect({
      name: updated.name,
      reference: updated.reference,
      clientId: updated.client?.id ?? null,
    }).toEqual({
      name: EDITED_NAME,
      reference: REFERENCE,
      clientId: client.id,
    });

    // Archive the matter from the matters list context menu.
    await page.goto("/workspaces", { waitUntil: "commit" });
    const matterLink = page
      .getByRole("main")
      .getByRole("link", { name: EDITED_NAME });
    await expect(matterLink).toBeVisible(ready);
    await matterLink.click({ button: "right", ...ready });
    await page
      .getByRole("menuitem", { name: "Archive", exact: true })
      .click(ready);
    await expect(matterLink).toBeHidden(ready);

    const archivedStored = await readMatter();
    expect(archivedStored).toMatchObject({
      id: matter.id,
      name: EDITED_NAME,
      reference: REFERENCE,
      status: "archived",
      client: { id: client.id, displayName: client.displayName },
    });

    // Open the archived matter, verify read-only banner and restore it.
    await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
    const archivedMain = page.getByRole("main");
    await expect(
      archivedMain.getByText("This matter is archived and read-only.", {
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(
      archivedMain.getByText(REFERENCE, { exact: true }),
    ).toBeVisible(ready);
    await expect(
      archivedMain.getByRole("link", { name: client.displayName }),
    ).toBeVisible(ready);

    const unarchiveButton = page.getByRole("button", {
      name: "Unarchive",
      exact: true,
    });
    await unarchiveButton.click(ready);
    await expect(
      unarchiveButton,
      "unarchived matter leaves archived read-only view",
    ).toBeHidden(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(page.getByRole("button", { name: "Matter info" })).toBeVisible(
      ready,
    );
    const restoredStored = await readMatter();
    expect(
      restoredStored.status,
      "unarchived matter returns to active status",
    ).toBe("active");
    expect(restoredStored).toMatchObject({
      id: matter.id,
      name: EDITED_NAME,
      reference: REFERENCE,
      status: "active",
      client: { id: client.id, displayName: client.displayName },
    });

    // Establish that the matter is indexed in search before deleting it.
    await expect
      .poll(async () => {
        const searched = await apiPost<SearchResult>(
          request,
          "/search",
          matterSearchBody(EDITED_NAME),
        );
        return searched.hits.some(
          (hit) => "workspaceId" in hit && hit.workspaceId === matter.id,
        );
      }, ready)
      .toBe(true);

    // Delete the matter and confirm it is gone from lists and search while the contact stays.
    await page.getByRole("button", { name: "Matter info" }).click(ready);
    await page
      .getByRole("button", { name: "Delete matter", exact: true })
      .click(ready);
    const confirmDialog = page.getByRole("alertdialog");
    await confirmDialog
      .getByRole("textbox", { name: "Type the name to confirm", exact: true })
      .fill(EDITED_NAME);
    await confirmDialog
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);

    await page.waitForURL(/\/workspaces\/?$/u, ready);
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("main").getByRole("link", { name: neighbour.name }),
    ).toBeVisible(ready);
    await expect(
      page.getByRole("main").getByRole("link", { name: EDITED_NAME }),
    ).toHaveCount(0);

    const remaining = await apiGet<WorkspaceList>(request, "/workspaces");
    expect(
      remaining.workspaces.map(({ id }) => id),
      "only the deleted matter left the list",
    ).toEqual([neighbour.id]);
    expect(await apiStatus(request, `/workspaces/${matter.id}`)).toBe(404);

    // Wait for the deletion cleanup and search projection to reflect the removal.
    await expect
      .poll(async () => {
        const searched = await apiPost<SearchResult>(
          request,
          "/search",
          matterSearchBody(EDITED_NAME),
        );
        return searched.hits.filter(
          (hit) => "workspaceId" in hit && hit.workspaceId === matter.id,
        ).length;
      }, ready)
      .toBe(0);

    const keptContact = await apiGet<ContactDetail>(
      request,
      `/contacts/${client.id}`,
    );
    expect(keptContact).toMatchObject({
      id: client.id,
      displayName: client.displayName,
    });
  },
);
