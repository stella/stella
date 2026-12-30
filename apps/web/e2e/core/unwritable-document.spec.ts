import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiUploadDocx,
} from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentVersionIds,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect, test as base } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const name = "Unwritable.docx";
const typed = "KEPTTEXT";
const copy = {
  notice: messages.folio.unsavedCopySafe,
  status: messages.folio.unsavedCopyStatus,
};

/**
 * Every part of a Word file is packed through this browser class. While the
 * page carries the mark no file can be built, neither from the document's own
 * file nor anew.
 */
const refuseWriting = async (page: Page, on: boolean) => {
  await page.evaluate((value) => {
    Reflect.set(globalThis, "refuseWriting", value);
  }, on);
};

const prepareRefusal = async (page: Page) => {
  await page.addInitScript(() => {
    const Native = globalThis.CompressionStream;
    globalThis.CompressionStream = class extends Native {
      constructor(format: CompressionFormat) {
        if (Reflect.get(globalThis, "refuseWriting") === true) {
          throw new Error("The part cannot be written");
        }
        super(format);
      }
    };
  });
};

type CopyList = ApiOk<
  "v1/entities/:workspaceId/entity/:entityId/unsaved-copies",
  "get"
>;

type Opened = {
  documentPath: string;
  storedCopies: () => Promise<CopyList["copies"]>;
  /** Shows the document in a page, for reading. */
  show: (page: Page) => Promise<void>;
  /** Types into the document while it cannot be written. */
  typeUnwritable: () => Promise<void>;
  close: () => Promise<void>;
  /** The text of the document's current version. */
  storedText: () => Promise<string>;
  expectOneVersion: () => Promise<void>;
  expectSeparateCopy: () => Promise<void>;
};

const test = base.extend<{ opened: Opened }>({
  opened: async ({ browserErrors, page, request }, provide, testInfo) => {
    browserErrors.expectCaptured(/action-failure\] docx-editor/u);
    await prepareRefusal(page);
    const workspace = await createTestWorkspace(request, "unwritable");
    try {
      const { entityId } = await apiUploadDocx(
        request,
        workspace.id,
        workspace.filePropertyId,
        {
          name,
          mimeType: DOCX_MIME_TYPE,
          buffer: await readFile(
            path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
          ),
        },
      );
      const entityPath = `/entities/${workspace.id}/entity/${entityId}`;
      const versions = async () =>
        await readDocumentVersionIds(request, entityPath);
      const before = await versions();
      const storedText = async (id: string = entityId) => {
        const field =
          findFileFieldForProperty(
            await readEntity(request, workspace.id, id),
            workspace.filePropertyId,
          ) ?? panic("Missing document file");
        const bytes = await apiDownloadFileField(
          request,
          workspace.id,
          field.id,
        );
        return plainDocumentText(await readDocumentXml(bytes));
      };
      const show = async (tab: Page) => {
        await tab.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
          waitUntil: "domcontentloaded",
        });
        await openSavedView(tab, "Table", ready);
        await tab
          .getByRole("grid")
          .getByRole("button", { exact: true, name })
          .click(ready);
        await expect(
          tab.locator(".layout-run-text", {
            hasText: "Stella E2E test document.",
          }),
        ).toBeVisible(ready);
      };
      await show(page);
      await provide({
        documentPath: `/v1${entityPath}`,
        storedCopies: async () => {
          const result = await apiGet<CopyList>(
            request,
            `${entityPath}/unsaved-copies`,
          );
          return result.copies;
        },
        show,
        typeUnwritable: async () => {
          const line = page.locator(".layout-run-text", {
            hasText: "Stella E2E test document.",
          });
          await line.click(ready);
          await expect(
            page.locator(
              '[aria-label="Document content"][contenteditable="true"]',
            ),
          ).toBeVisible(ready);
          await refuseWriting(page, true);
          await line.click();
          await page.keyboard.press("End");
          await page.keyboard.type(typed);
          await expect(
            page.locator(".layout-run-text", { hasText: typed }),
          ).toBeVisible(ready);
        },
        close: async () =>
          await page
            .locator('[data-slot="inspector-panel-header"]')
            .getByRole("button", { exact: true, name: "Close" })
            .click(ready),
        storedText,
        expectSeparateCopy: async () => {
          expect(await versions()).toEqual(before);
          const { items } = await apiPost<
            ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
          >(request, `/entities/${workspace.id}/filesystem-tree`, {});
          const others = items.filter((item) => item.entityId !== entityId);
          expect(others).toHaveLength(1);
          const sibling = others.at(0) ?? panic("Missing separate document");
          expect(await storedText(sibling.entityId)).toContain(typed);
        },
        expectOneVersion: async () => {
          const after = await versions();
          expect(after).toHaveLength(before.length + 1);
          expect(after.slice(1)).toEqual(before);
        },
      });
    } finally {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  },
});

test(
  "text a document cannot hold outlives closing, a reload and a second tab",
  { tag: CORE_WORKFLOW.recoverCopy },
  async ({ context, opened, page }, testInfo) => {
    const picture = async (tab: Page, title: string) =>
      await testInfo.attach(title, {
        body: await tab.screenshot(),
        contentType: "image/png",
      });
    await opened.typeUnwritable();
    await expect(page.getByText(copy.status).first()).toBeVisible(ready);
    await picture(page, "kept");
    await test.step("a second tab shows that the copy exists", async () => {
      const second = await context.newPage();
      await opened.show(second);
      await expect(second.getByText(copy.notice)).toBeVisible(ready);
      await picture(second, "second-tab");
      await second.setViewportSize({ width: 1920, height: 1080 });
      await second
        .getByRole("button", {
          name: messages.inspector.moveToMain,
          exact: true,
        })
        .click(ready);
      await expect(
        second.getByRole("button", {
          name: messages.workspaces.pdf.backToPeek,
          exact: true,
        }),
      ).toBeVisible(ready);
      const notice = second
        .getByRole("status")
        .filter({ hasText: copy.notice });
      const save = notice.getByRole("button", {
        name: messages.clauses.saveAsVersion,
        exact: true,
      });
      const download = notice.getByRole("button", {
        name: messages.common.download,
        exact: true,
      });
      await expect(save).toBeVisible(ready);
      await expect(download).toBeVisible(ready);
      await expect
        .poll(async () => {
          const primary = await save.boundingBox();
          const secondary = await download.boundingBox();
          return (
            primary !== null &&
            secondary !== null &&
            primary.x > secondary.x &&
            Math.abs(primary.y - secondary.y) < 1
          );
        }, ready)
        .toBe(true);
      await picture(second, "wide-copy");
      await second.close();
    });
    await test.step("closing says what happened and changes nothing", async () => {
      await opened.close();
      await expect(
        page.getByText(messages.folio.unsavedCopyKeptTitle).first(),
      ).toBeVisible(ready);
      await picture(page, "closed");
      expect(await opened.storedText()).not.toContain(typed);
    });
    await test.step("the text is there after a reload", async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      await opened.show(page);
      await expect(page.getByText(copy.notice)).toBeVisible(ready);
      expect(await opened.storedCopies()).toHaveLength(1);
      await picture(page, "reopened");
    });
    await test.step("it can be downloaded", async () => {
      const downloading = page.waitForEvent("download", ready);
      await page
        .getByRole("status")
        .filter({ hasText: copy.notice })
        .getByRole("button", {
          exact: true,
          name: messages.common.download,
        })
        .click(ready);
      const file = await (await downloading).path();
      expect(
        plainDocumentText(await readDocumentXml(await readFile(file))),
      ).toContain(typed);
    });
    await test.step("it becomes a document of its own beside the original", async () => {
      await page
        .getByRole("status")
        .filter({ hasText: copy.notice })
        .getByRole("button", { name: messages.common.actions, exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", {
          exact: true,
          name: messages.folio.unsavedCopySaveSeparately,
        })
        .click(ready);
      await expect(page.getByText(copy.notice)).toBeHidden(ready);
      expect(await opened.storedText()).not.toContain(typed);
      await expect(
        page.getByRole("grid").getByRole("button", { name: /Unwritable/u }),
      ).toHaveCount(2, ready);
      await opened.expectSeparateCopy();
      await picture(page, "separate-document");
    });
  },
);

const saveAndReopen = async (opened: Opened, page: Page) => {
  await refuseWriting(page, false);
  // The server stores the text before its answer reaches the page. Reads from
  // in between would show the text without counting as reads after the save.
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/desktop-edit-sessions\/[^/]+\/finalize\/?$/u.test(
        new URL(response.url()).pathname,
      ) &&
      response.ok(),
    ready,
  );
  await opened.close();
  await saved;
  await expect
    .poll(async () => await opened.storedText(), ready)
    .toContain(typed);
  await page.reload({ waitUntil: "domcontentloaded" });
  const requests: string[] = [];
  page.on("request", (request) =>
    requests.push(new URL(request.url()).pathname),
  );
  const document = page.waitForResponse(
    (response) => new URL(response.url()).pathname === opened.documentPath,
    ready,
  );
  await opened.show(page);
  expect(await (await document).json()).toMatchObject({
    hasUnsavedCopies: false,
  });
  await expect(
    page.locator(".layout-run-text", { hasText: typed }),
  ).toBeVisible(ready);
  await opened.expectOneVersion();
  expect(await opened.storedCopies()).toHaveLength(0);
  expect(requests).not.toContain(`${opened.documentPath}/unsaved-copies`);
  await expect(page.getByText(copy.notice)).toBeHidden(ready);
};

test(
  "text that reaches no server keeps the document open",
  { tag: CORE_WORKFLOW.retryWithoutCopy },
  async ({ browserErrors, opened, page }, testInfo) => {
    browserErrors.expectCaptured(/net::ERR_FAILED .*\/unsaved-copies\//u);
    let refused = false;
    await page.route("**/unsaved-copies/**", async (route) => {
      refused ||= route.request().method() === "PUT";
      await route.abort();
    });
    await opened.typeUnwritable();
    await expect(
      page.getByRole("alert").filter({ hasText: messages.common.notSaved }),
    ).toBeVisible(ready);
    await opened.close();
    await expect(
      page.getByText(messages.folio.unsavedCopyNotKeptTitle).first(),
    ).toBeVisible(ready);
    await expect(
      page.locator(".layout-run-text", { hasText: typed }),
    ).toBeVisible(ready);
    expect(refused).toBe(true);
    await testInfo.attach("not-kept", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await test.step("once the document can be written, closing saves it", async () => {
      await saveAndReopen(opened, page);
    });
  },
);

test(
  "the next good save of the same edit ends the copy",
  { tag: CORE_WORKFLOW.saveAfterCopy },
  async ({ opened, page }) => {
    await opened.typeUnwritable();
    await expect(page.getByText(copy.status).first()).toBeVisible(ready);
    await saveAndReopen(opened, page);
  },
);
