import { panic } from "better-result";
import { readFile } from "node:fs/promises";

import { RTF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiGet, apiPost } from "../../helpers/api";
import { test } from "../../helpers/own-organization-test";
import { readPdfPages } from "../../helpers/pdf";
import type { ApiOk } from "../../helpers/route-mock";
import { openSavedView } from "../../helpers/saved-views";
import { expectSharepointOff } from "../../helpers/sharepoint-off";
import { openSubmenu } from "../../helpers/submenu";
import { expect } from "../../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../../helpers/wait-budgets";
import { createTestWorkspace } from "../../helpers/workspace";
import { CORE_WORKFLOW } from "../workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const converted = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS };

const FILE_NAME = "Letter from the caretaker.rtf";
const SENTENCE = "The spare keys stay with the caretaker.";
const LETTER = Buffer.from(
  String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Arial;}}\f0\fs24 ${SENTENCE}\par}`,
);

test(
  "a letter no browser can show becomes readable through its PDF copy, and the original stays",
  { tag: CORE_WORKFLOW.filePdfCopy },
  async ({ browserErrors, page, request }) => {
    expectSharepointOff(browserErrors);
    // timeout: a background worker converts the letter between two visits
    test.setTimeout(120_000);
    const matter = await createTestWorkspace(request, "spare-keys");
    const row = page
      .locator('[data-slot="workspace-shell-content"]')
      .getByTitle(FILE_NAME, { exact: true });

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Files", ready);
    const chooser = page.waitForEvent("filechooser", ready);
    await page
      .getByRole("button", { name: "Upload your first documents", exact: true })
      .click(ready);
    await (
      await chooser
    ).setFiles({ name: FILE_NAME, mimeType: RTF_MIME_TYPE, buffer: LETTER });
    await expect(row).toBeVisible(ready);
    // The person leaves at once; the copy is made without them.
    await page.goto("/chat", { waitUntil: "commit" });

    const { items } = await apiPost<
      ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
    >(request, `/entities/${matter.id}/filesystem-tree`, {});
    const [letter, ...others] = items;
    expect(others, "the letter is stored once").toEqual([]);
    const { entityId } = letter ?? panic("The letter is not stored");
    const readFileField = async () => {
      const { fields } = await apiGet<
        ApiOk<"v1/entities/:workspaceId/entity/:entityId", "get">
      >(request, `/entities/${matter.id}/entity/${entityId}`);
      for (const { content, id } of fields) {
        if (content.type === "file") {
          return { content, id };
        }
      }
      return panic("The letter holds no file");
    };
    await expect
      .poll(async () => (await readFileField()).content.pdfFileId, {
        ...converted,
        message: "the letter gets a PDF copy",
      })
      .not.toBeNull();

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Files", ready);
    await row.click({ ...ready, button: "right" });
    await page
      .getByRole("menuitem", { name: "Preview", exact: true })
      .click(ready);
    const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
    await expect(pane.getByText(SENTENCE)).toBeVisible(ready);

    await row.click({ ...ready, button: "right" });
    const asPdf = page.getByRole("menuitem", {
      name: "Download as PDF",
      exact: true,
    });
    await openSubmenu({
      trigger: page.getByRole("menuitem", {
        name: "Download as…",
        exact: true,
      }),
      item: asPdf,
    });
    const downloading = page.waitForEvent("download", ready);
    await asPdf.click(ready);
    const copy = await downloading;
    expect(copy.suggestedFilename()).toBe("Letter from the caretaker.pdf");
    const pages = await readPdfPages(await readFile(await copy.path()));
    expect(pages.map(({ text }) => text.trim())).toEqual([SENTENCE]);

    const { content, id } = await readFileField();
    expect(content).toMatchObject({
      fileName: FILE_NAME,
      mimeType: RTF_MIME_TYPE,
    });
    const kept = await apiDownloadFileField(request, matter.id, id);
    expect(kept.equals(LETTER), "the original letter is unchanged").toBe(true);
  },
);
