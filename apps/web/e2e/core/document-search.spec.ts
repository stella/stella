import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";
import { mkdir, writeFile } from "node:fs/promises";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiPost, apiUploadDocx } from "../helpers/api";
import { readEntity } from "../helpers/docx";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { dropNativeFiles } from "../helpers/native-file-drop";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
// Text is read every two minutes and the search index is repaired every
// minute, so a file that just missed both is found after a little over three.
const indexed = { timeout: 210_000 };
const TEST_TIMEOUT_MS = 420_000;

const RARE_WORD = "zelkovite";
const PASSAGE = `The boundary wall is faced with ${RARE_WORD} panels.`;
const FIRST_NAME = "Site survey";
const NEW_NAME = "North boundary survey";
const SHARED = "Panel schedule.docx";

const findWord = async (request: APIRequestContext) => {
  const { hits } = await apiPost<ApiOk<"v1/search", "post">>(
    request,
    "/search",
    { query: RARE_WORD },
  );
  return hits.map(({ title }) => title).toSorted();
};

const openSearch = async (page: Page) => {
  await page.keyboard.press("ControlOrMeta+k");
  const input = page.getByRole("combobox", { exact: true, name: "Search" });
  await expect(input).toBeVisible(ready);
  await input.fill(RARE_WORD);
  return page.getByRole("dialog").filter({ has: input });
};

test(
  "a renamed upload is found by its text, opened and gone after deletion",
  { tag: CORE_WORKFLOW.searchDocument },
  async ({ colleague, page, request }, testInfo) => {
    // timeout: reading the text and repairing the index run on schedules
    // that together can take over three minutes.
    test.setTimeout(TEST_TIMEOUT_MS);
    const matter = await createTestWorkspace(request, "boundary-review");
    const shared = await createTestWorkspace(request, "shared-review", {
      memberUserIds: [colleague.userId],
    });
    // The same word stands in a file the colleague may open, so an empty
    // answer for the other one is about access and not about a slow index.
    await apiUploadDocx(request, shared.id, shared.filePropertyId, {
      name: SHARED,
      mimeType: DOCX_MIME_TYPE,
      buffer: await docxWithParagraphs([`Order the ${RARE_WORD} panels.`]),
    });

    const disk = testInfo.outputPath("disk");
    await mkdir(disk, { recursive: true });
    const file = `${disk}/${FIRST_NAME}.docx`;
    await writeFile(
      file,
      await docxWithParagraphs(["Survey of the north boundary.", PASSAGE]),
    );
    const shell = page.locator('[data-slot="workspace-shell-content"]');
    const row = (name: string) =>
      shell.getByTitle(`${name}.docx`, { exact: true });
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files", ready);
    const area =
      (await shell.boundingBox()) ?? panic("The Files view has no size");
    await dropNativeFiles(
      page,
      { x: area.x + area.width / 2, y: area.y + area.height - 16 },
      { dragOperationsMask: 1, files: [file], items: [] },
    );
    const files = async () => {
      const { items } = await apiPost<
        ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
      >(request, `/entities/${matter.id}/filesystem-tree`, {});
      return items.map(({ entityId }) => entityId);
    };
    // A pending upload draws the same row as a stored file.
    await expect.poll(async () => await files(), ready).toHaveLength(1);
    const [entityId] = await files();
    if (entityId === undefined) {
      panic("The uploaded file is not listed");
    }

    // The new name arrives while the text still waits to be read.
    await row(FIRST_NAME).click({ ...ready, button: "right" });
    await page
      .getByRole("menuitem", { exact: true, name: "Rename" })
      .click(ready);
    const name = shell.getByRole("textbox");
    await name.fill(NEW_NAME, ready);
    await name.press("Enter");
    await expect(row(NEW_NAME)).toBeVisible(ready);
    await expect
      .poll(async () => {
        const { fields } = await readEntity(request, matter.id, entityId);
        return fields.map(({ content }) => content.fileName);
      }, ready)
      .toContain(`${NEW_NAME}.docx`);

    await expect
      .poll(async () => await findWord(request), {
        ...indexed,
        message: "both files are found by a word of their text",
      })
      .toEqual([`${NEW_NAME}.docx`, SHARED]);
    await expect
      .poll(async () => await findWord(colleague.api), {
        ...ready,
        message: "the colleague finds only the file they may open",
      })
      .toEqual([SHARED]);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(row(NEW_NAME)).toBeVisible(ready);
    const search = await openSearch(page);
    const found = search.getByRole("option").filter({
      hasText: `${NEW_NAME}.docx`,
    });
    await expect(found).toHaveCount(1, ready);
    await expect(found.locator("mark")).toHaveText(RARE_WORD, ready);
    await expect(search.getByText(FIRST_NAME)).toHaveCount(0);
    await found.hover();
    await expect(
      search.locator(".layout-run-text", { hasText: PASSAGE }),
    ).toBeVisible(ready);
    await expect(search.getByText("1 / 1", { exact: true })).toBeVisible(ready);
    await found.click(ready);
    await expect(page).toHaveURL(
      (url) =>
        url.pathname.endsWith("/document") &&
        url.searchParams.get("entity") === entityId,
      ready,
    );
    await expect(
      page.locator(".layout-run-text", { hasText: PASSAGE }),
    ).toBeVisible(ready);

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files", ready);
    await row(NEW_NAME).click({ ...ready, button: "right" });
    await page
      .getByRole("menuitem", { exact: true, name: "Delete" })
      .click(ready);
    await page
      .getByRole("alertdialog", { name: "Delete item" })
      .getByRole("button", { exact: true, name: "Delete" })
      .click(ready);
    await expect(
      page.getByText(`Deleted: ${NEW_NAME}.docx`, { exact: true }),
    ).toBeVisible(ready);
    await expect
      .poll(async () => await findWord(request), {
        ...ready,
        message: "a deleted file is no longer found",
      })
      .toEqual([SHARED]);
    expect(await files()).toEqual([]);

    await page.reload({ waitUntil: "domcontentloaded" });
    const again = await openSearch(page);
    await expect(
      again.getByRole("option").filter({ hasText: SHARED }),
    ).toHaveCount(1, ready);
    await expect(again.getByText(NEW_NAME)).toHaveCount(0);
  },
);
