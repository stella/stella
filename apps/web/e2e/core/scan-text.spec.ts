import type { Browser } from "@playwright/test";
import { readFile } from "node:fs/promises";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiUploadDocx, apiWrite } from "../helpers/api";
import { runApiScript } from "../helpers/api-script";
import { readDocumentHistory } from "../helpers/docx";
import {
  globalSearchOptions,
  openGlobalSearch,
} from "../helpers/global-search";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import { imagePdf, readPdfPages } from "../helpers/pdf";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { newWatchedPage } from "../helpers/storm-watch-fixture";
import { openSubmenu } from "../helpers/submenu";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
// Queued scans are released in batches. The journey makes the next batch due at
// once; the running API releases it within a minute, then the page is read.
const RELEASE_SCANS_JOB = "documentProcessing.dispatchOcr.configuredInterval";
const JOB_SCRIPT_TIMEOUT_MS = 30_000;
const recognized = { timeout: 180_000 };
const TEST_TIMEOUT_MS = 300_000;

const FILE_NAME = "Handover protocol.pdf";
const RARE_WORD = "lighthouse";
const LINES = [
  "HANDOVER PROTOCOL",
  `The keys of the ${RARE_WORD} were returned.`,
];
const SCAN = { width: 1240, height: 1754 };

/** A page as a scanner delivers it: a picture without any text. */
const scanPage = async (browser: Browser) => {
  const page = await newWatchedPage(browser, { viewport: SCAN });
  try {
    await page.setContent(
      `<body style="margin:120px;background:#fff;font:44px/2 Arial,sans-serif">${LINES.map((line) => `<p>${line}</p>`).join("")}</body>`,
    );
    return await page.screenshot({ quality: 90, type: "jpeg" });
  } finally {
    await page.close();
  }
};

test(
  "a scanned PDF becomes searchable while its original stays",
  { tag: CORE_WORKFLOW.scanToText },
  async ({ browser, page, request }) => {
    // timeout: releasing the scan, reading it and indexing its text are three
    // background steps, and the first may start only after a minute.
    test.setTimeout(TEST_TIMEOUT_MS);
    const matter = await createTestWorkspace(request, "handover");
    const original = imagePdf({ jpeg: await scanPage(browser), ...SCAN });
    expect((await readPdfPages(original)).at(0)?.text.trim()).toBe("");
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: FILE_NAME, mimeType: PDF_MIME_TYPE, buffer: original },
    );

    const row = page
      .locator('[data-slot="workspace-shell-content"]')
      .getByTitle(FILE_NAME, { exact: true });
    const openFiles = async () => {
      await openSavedView(page, "Files", ready);
      await expect(row).toBeVisible(ready);
    };
    const chooseRecognition = async () => {
      await row.click({ ...ready, button: "right" });
      const file = page.getByRole("menuitem", {
        exact: true,
        name: FILE_NAME,
      });
      await openSubmenu({
        trigger: page.getByRole("menuitem", {
          exact: true,
          name: "Queue for OCR",
        }),
        item: file,
      });
      return file;
    };
    const queueForRecognition = async () => {
      const file = await chooseRecognition();
      const answered = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith("/ocr"),
        ready,
      );
      await file.click(ready);
      const response = await answered;
      expect(response.ok()).toBe(true);
      const {
        outcome,
        runId,
      }: ApiOk<"v1/entities/:workspaceId/entity/:entityId/ocr", "post"> =
        await response.json();
      return { outcome, runId };
    };

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openFiles();
    // The first request never reaches the service: the person is told so, and
    // asking again queues the scan.
    let dropped = 0;
    await page.route(
      ({ pathname }) => pathname.endsWith(`/entity/${entityId}/ocr`),
      async (route) => {
        if (dropped > 0) {
          await route.fallback();
          return;
        }
        dropped += 1;
        await route.abort("connectionreset");
      },
    );
    await (await chooseRecognition()).click(ready);
    await closeNotice(
      page,
      page.getByRole("heading", {
        exact: true,
        name: "Couldn't queue text recognition",
      }),
      ready,
    );
    expect(dropped).toBe(1);
    const queued = await queueForRecognition();
    expect(queued.outcome).toBe("queued");
    await expect(page.getByText(/^Text recognition queued/u)).toBeVisible(
      ready,
    );

    // The page is left while the scan waits; asking again joins the same job.
    await page.reload({ waitUntil: "domcontentloaded" });
    await openFiles();
    const again = await queueForRecognition();
    expect(again.runId, "a second request joins the waiting one").toBe(
      queued.runId,
    );

    const foundTitles = async () => {
      const { hits } = await apiWrite(request, {
        method: "post",
        path: "v1/search",
        body: {
          query: RARE_WORD,
          workspaceIds: [],
          types: [],
          kinds: [],
          editedByUserIds: [],
          mimeTypes: [],
        },
      });
      return hits.map(({ title }) => title);
    };
    expect(await foundTitles(), "nothing holds the word yet").toEqual([]);
    await runApiScript("bring-job-forward.ts", [RELEASE_SCANS_JOB], {
      timeoutMs: JOB_SCRIPT_TIMEOUT_MS,
    });
    await expect
      .poll(foundTitles, {
        ...recognized,
        message: "the scan is found by a word on its page",
      })
      .toEqual([FILE_NAME]);

    await page.reload({ waitUntil: "domcontentloaded" });
    await openFiles();
    const download = async (format: string) => {
      await row.click({ ...ready, button: "right" });
      const item = page.getByRole("menuitem", { exact: true, name: format });
      await openSubmenu({
        trigger: page.getByRole("menuitem", {
          exact: true,
          name: "Download as…",
        }),
        item,
      });
      const downloading = page.waitForEvent("download", ready);
      await item.click(ready);
      const file = await downloading;
      return {
        bytes: await readFile(await file.path()),
        name: file.suggestedFilename(),
      };
    };
    const text = await download("Extracted text (.txt)");
    expect(text.name).toBe("Handover protocol.txt");
    expect(text.bytes.toString("utf-8")).toContain(RARE_WORD);
    const searchable = await download("Searchable PDF");
    expect(searchable.name).toBe("Handover protocol-searchable.pdf");
    const [recognizedPage, ...others] = await readPdfPages(searchable.bytes);
    expect(recognizedPage?.text).toContain(RARE_WORD);
    expect(others).toEqual([]);

    const input = await openGlobalSearch(page);
    await input.fill(RARE_WORD, ready);
    const found = globalSearchOptions(page).filter({ hasText: FILE_NAME });
    await expect(found.locator("mark")).toHaveText(RARE_WORD, ready);
    await found.dblclick(ready);
    await expect(page).toHaveURL(
      ({ searchParams }) => searchParams.get("entity") === entityId,
      ready,
    );

    const { versions } = await readDocumentHistory(
      request,
      `/entities/${matter.id}/entity/${entityId}`,
    );
    expect(versions.map(({ file }) => file?.fieldId)).toEqual([fieldId]);
    const kept = await apiDownloadFileField(request, matter.id, fieldId);
    expect(kept.equals(original), "the original scan is unchanged").toBe(true);
  },
);
