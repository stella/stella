import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { rawBytesCarrySignature } from "@stll/pdf-engine/signatures";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiGet, apiUploadDocx } from "../helpers/api";
import {
  connectDesktopSigner,
  verifySignedPdf,
} from "../helpers/desktop-signer";
import { readDocumentHistory } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import { readPdfPages, textPdf } from "../helpers/pdf";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
// The page asks about an unopened link every few seconds.
const EXPIRY_NOTICE_MS = 30_000;
const TEST_TIMEOUT_MS = 300_000;

const FILE_NAME = "Lease amendment.pdf";
const TERM = "The lease ends on the last day of June.";
const PAGES = [["Lease amendment", TERM], ["Signatures of both parties"]];

const selectLine = async (page: Page, words: string) => {
  const line = page
    .locator("[data-text-layer]")
    .locator("span", { hasText: words })
    .first();
  await expect(line).toBeVisible(ready);
  const box = (await line.boundingBox()) ?? panic("The line has no size");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 1, y, { steps: 8 });
  await page.mouse.up();
};

/** Presses `start` and returns the link the page hands to the computer. */
const handOff = async (page: Page, start: () => Promise<void>) => {
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/pdf-signing-handoffs"),
    ready,
  );
  await start();
  const response = await answered;
  expect(response.ok()).toBe(true);
  const {
    deepLinkUrl,
    expiresAt,
  }: ApiOk<"v1/entities/:workspaceId/pdf-signing-handoffs", "post"> =
    await response.json();
  const sentAt = response.headers()["date"] ?? panic("The reply has no date");
  return {
    deepLinkUrl,
    lifetimeMs: Date.parse(expiresAt) - Date.parse(sentAt),
  };
};

test(
  "a marked PDF is signed on the computer after a first link expired",
  { tag: CORE_WORKFLOW.signPdf },
  async ({ page, request }, testInfo) => {
    // timeout: the first signing link has to live out its life, two minutes
    // unless the stack shortens it.
    test.setTimeout(TEST_TIMEOUT_MS);
    const matter = await createTestWorkspace(request, "lease-signing");
    const original = textPdf(PAGES);
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: FILE_NAME,
        mimeType: PDF_MIME_TYPE,
        buffer: original,
      },
    );
    const entityPath = `/entities/${matter.id}/entity/${entityId}`;
    const signer = await connectDesktopSigner(
      request,
      testInfo.outputPath("signer"),
    );

    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
      { waitUntil: "domcontentloaded" },
    );
    await selectLine(page, TERM);
    await page
      .getByRole("button", { exact: true, name: "Yellow" })
      .click(ready);
    const mark = page.locator("[data-document-mark-id]");
    await expect(mark).toHaveCount(1, ready);
    const quotes = async (field: string) => {
      const { items } = await apiGet<
        ApiOk<
          "v1/entities/:workspaceId/entity/:entityId/field/:fieldId/annotations",
          "get"
        >
      >(request, `${entityPath}/field/${field}/annotations`);
      return items.map(({ quote }) => quote);
    };
    await expect.poll(async () => await quotes(fieldId), ready).toEqual([TERM]);

    const pages = page.getByRole("list", { name: "PDF pages" });
    const editPages = page.getByRole("button", { name: "Edit pages" });
    await editPages.click(ready);
    await expect(pages).toBeVisible(ready);
    await page.getByRole("checkbox", { name: "Select page 2" }).click(ready);
    await page.getByRole("button", { name: "Rotate right" }).click(ready);
    await expect(page.getByRole("article", { name: "Page 2" })).toContainText(
      "90°",
    );
    await page.getByRole("button", { name: "Save version" }).click(ready);
    await expect(page.getByText("Version saved", { exact: true })).toBeVisible(
      ready,
    );
    await expect(pages).toBeHidden(ready);
    const history = async () => await readDocumentHistory(request, entityPath);
    const expectNewestOpen = async (message: string) => {
      const newest =
        (await history()).versions.at(0)?.file?.fieldId ??
        panic("The newest version has no file");
      await expect(page, message).toHaveURL(
        ({ searchParams }) => searchParams.get("field") === newest,
        ready,
      );
      return newest;
    };
    await expectNewestOpen("the open document moves on to the saved version");

    await editPages
      .locator("..")
      .getByRole("button", { name: "Sign with stella desktop" })
      .click(ready);
    await page.getByRole("button", { name: "Zoom in" }).click(ready);
    const placement = page.getByRole("group", { name: "Sign PDF" });
    await placement
      .getByRole("button", { name: "Place on last page" })
      .click(ready);
    const unanswered = await handOff(page, async () => {
      await placement
        .getByRole("button", { name: "Sign with stamp" })
        .click(ready);
    });
    await expect(page.getByText("Waiting for stella desktop")).toBeVisible(
      ready,
    );

    await expect(
      page.getByText("stella desktop did not open the PDF"),
    ).toBeVisible({
      timeout: unanswered.lifetimeMs + EXPIRY_NOTICE_MS,
    });
    const refused = await signer.redeem(unanswered.deepLinkUrl);
    expect(refused.status, "an expired link signs nothing").toBe(404);
    const link = await handOff(page, async () => {
      await page
        .getByRole("button", { exact: true, name: messages.common.retry })
        .click();
    });
    expect(link.deepLinkUrl).not.toBe(unanswered.deepLinkUrl);
    expect(await signer.sign(link.deepLinkUrl)).toEqual({
      documentName: FILE_NAME,
      baseVersion: 2,
      version: 3,
    });

    await expect(page.getByText("PDF signed", { exact: true })).toBeVisible(
      ready,
    );
    await expect(
      page.getByText("The signature was saved as version 3."),
    ).toBeVisible();
    const signedField = await expectNewestOpen(
      "the open document moves on to the signed version",
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(mark, "the mark stays on the signed version").toHaveCount(
      1,
      ready,
    );
    await page.getByRole("tab", { name: "Version history" }).click(ready);
    await expect(
      page.getByRole("button", { name: /^v3\s+Current/u }),
    ).toBeVisible(ready);

    const saved = await history();
    expect(saved.versions.map(({ versionNumber }) => versionNumber)).toEqual([
      3, 2, 1,
    ]);
    expect(saved.currentVersionId).toBe(saved.versions.at(0)?.id);
    expect(saved.versions.at(2)?.file?.fieldId).toBe(fieldId);
    expect(await quotes(signedField)).toEqual([TERM]);
    const kept = await apiDownloadFileField(request, matter.id, fieldId);
    expect(kept.equals(original)).toBe(true);
    const signed = await apiDownloadFileField(request, matter.id, signedField);
    const certificate = await verifySignedPdf(
      signed,
      testInfo.outputPath("verify"),
    );
    expect(
      certificate.equals(signer.certificate),
      "the file is signed with the person's certificate",
    ).toBe(true);
    const pagesSaved = await readPdfPages(signed);
    expect(pagesSaved.map(({ rotation }) => rotation)).toEqual([0, 90]);
    expect(pagesSaved.at(0)?.text).toContain(TERM);

    const editor = messages.workspaces.pdf.contentEditor;
    const heading = page
      .locator("[data-text-layer] span", { hasText: "Lease amendment" })
      .first();
    const warning = page.getByRole("alertdialog", {
      name: editor.unsignedTitle,
    });
    await page
      .getByRole("button", { name: editor.edit, exact: true })
      .click(ready);
    await warning
      .getByRole("button", { name: messages.common.cancel })
      .click(ready);
    await expect(warning).toBeHidden(ready);
    expect((await history()).versions).toHaveLength(3);
    await heading.click(ready);
    await warning
      .getByRole("button", { name: editor.unsignedAction })
      .click(ready);
    const draft = page.getByRole("textbox", { name: editor.editText });
    await expect(draft).toHaveValue("Lease amendment", ready);
    expect((await history()).versions).toHaveLength(3);
    await draft.fill("Lease update");
    await draft.press("Enter");
    await page.getByRole("button", { name: "Save version" }).click(ready);
    await expect
      .poll(async () => (await history()).versions.length, ready)
      .toBe(4);
    const editedField = await expectNewestOpen(
      "the unsigned version opens after saving",
    );
    const edited = await apiDownloadFileField(request, matter.id, editedField);
    expect(rawBytesCarrySignature(edited)).toBe(false);
    expect((await readPdfPages(edited)).at(0)?.text).toContain("Lease update");
    expect(
      (await apiDownloadFileField(request, matter.id, signedField)).equals(
        signed,
      ),
    ).toBe(true);
  },
);
