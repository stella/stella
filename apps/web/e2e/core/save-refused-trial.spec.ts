import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const typed = "KEPTTEXT";

test("a document the editor cannot write stays open with its text", async ({
  page,
  context,
  request,
  browserErrors,
}, testInfo) => {
  browserErrors.expectCaptured(/action-failure\] docx-editor/u);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // The editor writes its file through this browser class. While the page
  // carries the mark, writing throws inside the editor.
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
  const refuse = async (on: boolean) => {
    await page.evaluate((value) => {
      Reflect.set(globalThis, "refuseWriting", value);
    }, on);
  };
  const workspace = await createTestWorkspace(request, "save-refused");
  try {
    const name = "Refused.docx";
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
    const field = async () =>
      findFileFieldForProperty(
        await readEntity(request, workspace.id, entityId),
        workspace.filePropertyId,
      );
    const original = await field();
    await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`);
    await openSavedView(page, "Table", ready);
    const open = async () => {
      await page
        .getByRole("grid")
        .getByRole("button", { exact: true, name })
        .click(ready);
    };
    await open();
    const line = page.locator(".layout-run-text", {
      hasText: "Stella E2E test document.",
    });
    await line.click(ready);
    await expect(
      page.locator('[aria-label="Document content"][contenteditable="true"]'),
    ).toBeVisible(ready);
    await refuse(true);
    await line.click();
    await page.keyboard.press("End");
    await page.keyboard.type(typed);
    const text = page.locator(".layout-run-text", { hasText: typed });
    await expect(text).toBeVisible(ready);
    await test.step("the header says that it is not saved", async () => {
      await expect(
        page.getByRole("alert").filter({ hasText: messages.common.notSaved }),
      ).toBeVisible(ready);
      await testInfo.attach("not-saved", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    });
    const close = page
      .locator('[data-slot="inspector-panel-header"]')
      .getByRole("button", { exact: true, name: "Close" });
    await test.step("closing is refused with a message", async () => {
      await close.click(ready);
      await expect(
        page.getByText(messages.folio.saveSerializeFailedTitle).first(),
      ).toBeVisible(ready);
      await expect(
        page
          .getByRole("alert")
          .getByRole("button", { exact: true, name: messages.common.retry }),
      ).toBeVisible(ready);
      await testInfo.attach("close-refused", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    });
    await test.step("opening the file again shows the text", async () => {
      await open();
      await expect(text).toBeVisible(ready);
      await testInfo.attach("reopened", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    });
    await test.step("the text can be copied out", async () => {
      await text.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("ControlOrMeta+c");
      await expect
        .poll(
          async () =>
            await page.evaluate(
              async () => await navigator.clipboard.readText(),
            ),
          ready,
        )
        .toContain(typed);
    });
    await test.step("once it can be written, closing saves it", async () => {
      await refuse(false);
      await close.click(ready);
      await expect
        .poll(async () => (await field())?.id, ready)
        .not.toBe(original?.id);
      const saved = await field();
      const bytes = await apiDownloadFileField(
        request,
        workspace.id,
        saved?.id ?? "",
      );
      expect(plainDocumentText(await readDocumentXml(bytes))).toContain(typed);
    });
  } finally {
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
  }
});

test("a document the editor cannot write outlives a reload and a second tab", async ({
  page,
  context,
  request,
  browserErrors,
}, testInfo) => {
  browserErrors.tolerate({ pattern: /action-failure/u });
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
  const workspace = await createTestWorkspace(request, "save-refused-reload");
  try {
    const name = "Refused.docx";
    await apiUploadDocx(request, workspace.id, workspace.filePropertyId, {
      name,
      mimeType: DOCX_MIME_TYPE,
      buffer: await readFile(
        path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
      ),
    });
    const show = async (tab: typeof page) => {
      await tab.goto(`/workspaces/${workspace.id}/${workspace.viewId}`);
      await openSavedView(tab, "Table", ready);
      await tab
        .getByRole("grid")
        .getByRole("button", { exact: true, name })
        .click(ready);
      const line = tab.locator(".layout-run-text", {
        hasText: "Stella E2E test document.",
      });
      await expect(line).toBeVisible(ready);
      return line;
    };
    const picture = async (tab: typeof page, title: string) =>
      await testInfo.attach(title, {
        body: await tab.screenshot(),
        contentType: "image/png",
      });
    const line = await show(page);
    await line.click(ready);
    await expect(
      page.locator('[aria-label="Document content"][contenteditable="true"]'),
    ).toBeVisible(ready);
    await page.evaluate(() => {
      Reflect.set(globalThis, "refuseWriting", true);
    });
    await line.click();
    await page.keyboard.press("End");
    await page.keyboard.type(typed);
    const kept = page.locator(".layout-run-text", { hasText: typed });
    await expect(kept).toBeVisible(ready);
    await expect(
      page.getByRole("alert").filter({ hasText: messages.common.notSaved }),
    ).toBeVisible(ready);
    await test.step("second tab", async () => {
      const second = await context.newPage();
      await show(second);
      await picture(second, "second-tab");
      await expect
        .soft(second.locator(".layout-run-text", { hasText: typed }))
        .toBeVisible();
      await second.close();
      await expect.soft(kept, "the first tab keeps it").toBeVisible();
    });
    await test.step("reload", async () => {
      const asking = page.waitForEvent("dialog", ready);
      const reloading = page.reload();
      const dialog = await asking;
      expect(dialog.type(), "the browser asks first").toBe("beforeunload");
      await dialog.accept();
      await reloading;
      await show(page);
      await picture(page, "after-reload");
      await expect.soft(kept, "the text after the reload").toBeVisible();
    });
  } finally {
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
  }
});
