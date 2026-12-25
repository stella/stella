import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiPost, apiPut, apiUploadDocx } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { e2eEnv } from "../helpers/env";
import { signInToFeatureOrganization } from "../helpers/feature-organization";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const LIST_NAME = "Facts of the lease";
const SECTION = "Before the signing";
const COLUMN = "Raised by";
const RAISED_BY = "The tenant";
const FACT = "The landlord knew that the roof leaked.";
const DOCUMENT_NAME = "Letter about the roof.docx";
const QUOTE = "The roof of the hall has leaked since the last winter.";

/** The API answers the first POST to this address, and the reply gets lost. */
const loseFirstReply = async (page: Page, address: string) => {
  let replyLost = false;
  await page.route(
    ({ pathname }) => pathname.replace(/\/$/u, "") === address,
    async (route) => {
      if (replyLost || route.request().method() !== "POST") {
        await route.fallback();
        return;
      }
      replyLost = true;
      const saved = await route.fetch(ready);
      expect(saved.ok()).toBe(true);
      await route.abort("connectionreset");
    },
  );
};

test(
  "a list built by hand keeps its category, its column and a fact with the passage that proves it, each reviewed once",
  { tag: CORE_WORKFLOW.listBuild },
  async ({ page }, testInfo) => {
    // timeout: a list, its parts, a source and two reviews are saved in turn
    test.setTimeout(90_000);
    const api = await signInToFeatureOrganization(
      new URL(e2eEnv.webOrigin).origin,
    );
    try {
      const matter = await createTestWorkspace(api, "list-build");
      try {
        const { entityId: documentId } = await apiUploadDocx(
          api,
          matter.id,
          matter.filePropertyId,
          {
            name: DOCUMENT_NAME,
            mimeType: DOCX_MIME_TYPE,
            buffer: await docxWithParagraphs([QUOTE]),
          },
        );
        const { id: propertyId } = await apiPut<
          ApiOk<"v1/properties/:workspaceId", "put">
        >(api, `/properties/${matter.id}`, {
          name: COLUMN,
          contentType: "text",
          toolType: "manual-input",
        });

        const { cookies } = await api.storageState();
        await page.context().clearCookies();
        await page.context().addCookies(cookies);
        await page.goto(`/workspaces/${matter.id}/lists`, {
          waitUntil: "commit",
        });
        const main = page.getByRole("main");
        const formWith = (field: "textbox" | "combobox", name: string) =>
          main
            .locator("form")
            .filter({ has: page.getByRole(field, { name, exact: true }) });
        const add = async (form: ReturnType<typeof formWith>) =>
          await form
            .getByRole("button", { name: "Add", exact: true })
            .click(ready);
        const replyLost = page.getByRole("heading", {
          name: /^Network error\./u,
        });

        const newList = formWith("textbox", "Name");
        await newList
          .getByRole("textbox", { name: "Name", exact: true })
          .fill(LIST_NAME, ready);
        await add(newList);
        const listHeading = main.getByRole("heading", {
          name: LIST_NAME,
          exact: true,
        });
        await expect(listHeading).toBeVisible(ready);

        const newSection = formWith("textbox", "Category");
        await newSection
          .getByRole("textbox", { name: "Category", exact: true })
          .fill(SECTION, ready);
        await loseFirstReply(page, `/v1/lists/${matter.id}/sections`);
        await add(newSection);
        await expect(replyLost).toBeVisible(ready);
        // Closed, so that the next lost reply shows a notice of its own.
        await page
          .locator('[data-slot="toast-viewport"] > *')
          .filter({ has: replyLost })
          .getByRole("button", { name: "Close notification", exact: true })
          .click(ready);
        await expect(replyLost).toHaveCount(0, ready);
        await add(newSection);
        await expect(
          newSection.getByRole("textbox", { name: "Category", exact: true }),
        ).toHaveValue("", ready);

        const newColumn = formWith("combobox", "Columns");
        await newColumn
          .getByRole("combobox", { name: "Columns", exact: true })
          .click(ready);
        await page
          .getByRole("option", { name: COLUMN, exact: true })
          .click(ready);
        await add(newColumn);
        const columnHead = main.getByRole("columnheader", {
          name: COLUMN,
          exact: true,
        });
        await expect(columnHead).toBeVisible(ready);

        const newItem = formWith("textbox", "Add item");
        await newItem.getByRole("button", { name: /^Kind,/u }).click(ready);
        await page
          .getByRole("button", { name: "More entries", exact: true })
          .click(ready);
        await page.getByRole("button", { name: /^What we know/u }).click(ready);
        await newItem
          .getByRole("combobox", { name: "Group", exact: true })
          .click(ready);
        await page
          .getByRole("option", { name: SECTION, exact: true })
          .click(ready);
        await newItem
          .getByRole("textbox", { name: "Add item", exact: true })
          .fill(FACT);
        await add(newItem);
        const row = main.getByRole("row").filter({ hasText: FACT });
        await expect(row).toContainText(SECTION, ready);

        const listId =
          new URL(page.url()).searchParams.get("list") ??
          panic("The address does not name the new list");
        const readItems = async () =>
          await apiGet<ApiOk<"v1/lists/:workspaceId/:listId/items", "get">>(
            api,
            `/lists/${matter.id}/${listId}/items`,
          );
        const factId =
          (await readItems()).items.at(0)?.id ?? panic("The fact is not saved");
        // A colleague fills in the matter's own column.
        await apiPost(api, `/fields/${matter.id}`, {
          entityId: factId,
          propertyId,
          content: { version: 1, type: "text", value: RAISED_BY },
        });

        await row
          .getByRole("button", { name: "Document", exact: true })
          .click(ready);
        const panel = main.getByRole("complementary").filter({
          has: page.getByRole("heading", { name: "Document", exact: true }),
        });
        await panel
          .getByRole("button", { name: "Add source", exact: true })
          .click(ready);
        await panel
          .getByRole("combobox", { name: "Document", exact: true })
          .click(ready);
        await page.getByRole("option", { name: DOCUMENT_NAME }).click(ready);
        await panel
          .getByRole("textbox", {
            name: "Quoted passage (optional)",
            exact: true,
          })
          .fill(QUOTE);
        const save = panel.getByRole("button", { name: "Save", exact: true });
        await loseFirstReply(page, `/v1/lists/${matter.id}/item-sources`);
        await save.click(ready);
        await expect(replyLost).toBeVisible(ready);
        await save.click(ready);
        await expect(save).toHaveCount(0, ready);
        const source = panel.getByRole("article");
        await expect(source, "the passage is attached once").toHaveCount(
          1,
          ready,
        );
        await expect(source).toContainText(QUOTE);

        const acceptSource = source.getByRole("button", {
          name: "Accept",
          exact: true,
        });
        const acceptFact = row.getByRole("button", {
          name: "Accept",
          exact: true,
        });
        await acceptSource.click(ready);
        await expect(
          acceptSource,
          "the passage is marked as reviewed",
        ).toBeDisabled(ready);
        await acceptFact.click(ready);
        await expect(acceptFact, "the fact is marked as reviewed").toBeDisabled(
          ready,
        );

        await page.reload({ waitUntil: "commit" });
        await expect(listHeading).toBeVisible(ready);
        await expect(columnHead).toBeVisible(ready);
        await expect(row).toHaveCount(1, ready);
        await expect(row).toContainText("What we know");
        await expect(row).toContainText(SECTION);
        await expect(row).toContainText(RAISED_BY);
        await expect(acceptFact).toBeDisabled();
        await row
          .getByRole("button", { name: "Document", exact: true })
          .click(ready);
        await expect(source).toContainText(QUOTE, ready);
        await expect(source).toHaveCount(1);
        await expect(acceptSource).toBeDisabled();
        const history = panel.getByRole("listitem");
        for (const step of [
          "Added · Document",
          "Reviewed · Document",
          "Reviewed",
        ]) {
          await expect(
            history.getByText(step, { exact: true }),
            `the history tells “${step}” once`,
          ).toHaveCount(1, ready);
        }

        const list = await apiGet<
          ApiOk<"v1/lists/:workspaceId/:listId", "get">
        >(api, `/lists/${matter.id}/${listId}`);
        expect(list.name).toBe(LIST_NAME);
        expect(
          list.sections.map(({ name }) => name),
          "the repeated category is the same one",
        ).toEqual([SECTION]);
        expect(list.columns.map((column) => column.propertyId)).toEqual([
          propertyId,
        ]);
        const items = await readItems();
        expect(
          items.items.map((item) => ({
            name: item.name,
            itemType: item.itemType,
            sectionId: item.sectionId,
            reviewStatus: item.reviewStatus,
            values: item.customFields.map(({ content }) => content),
          })),
        ).toEqual([
          {
            name: FACT,
            itemType: "fact",
            sectionId: list.sections.at(0)?.id,
            reviewStatus: "verified",
            values: [{ version: 1, type: "text", value: RAISED_BY }],
          },
        ]);
        const sources = await apiGet<
          ApiOk<
            "v1/lists/:workspaceId/:listId/items/:itemEntityId/sources",
            "get"
          >
        >(api, `/lists/${matter.id}/${listId}/items/${factId}/sources`);
        expect(
          sources.items.map(
            ({ sourceEntityId, quote, verificationStatus }) => ({
              sourceEntityId,
              quote,
              verificationStatus,
            }),
          ),
        ).toEqual([
          {
            sourceEntityId: documentId,
            quote: QUOTE,
            verificationStatus: "verified",
          },
        ]);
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
