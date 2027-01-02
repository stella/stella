import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiUploadDocx } from "../helpers/api";
import { textPdf } from "../helpers/pdf";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

test("reading a PDF keeps the source page and the reader's type settings", async ({
  page,
  request,
}, testInfo) => {
  const matter = await createTestWorkspace(request, "pdf-reading");
  try {
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: "Lease.pdf",
        mimeType: PDF_MIME_TYPE,
        buffer: textPdf([
          ["Lease"],
          [
            "1. Rent is payable on the first day",
            "of each month.",
            "2. Notice must be in writing.",
          ],
          [],
          ["Schedule"],
        ]),
      },
    );
    const reader = messages.workspaces.pdf.reader;
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}&pdfPage=2`,
      { waitUntil: "domcontentloaded" },
    );
    await button(reader.readingMode).click({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    });
    const paragraph = page.getByText(
      "1. Rent is payable on the first day of each month.",
      { exact: true },
    );
    await expect(paragraph).toBeInViewport();
    await button(reader.readingSettings).click();
    await button(reader.largerText).click();
    await button(reader.sepia).click();
    await expect(paragraph).toHaveCSS("font-size", "19px");
    await page.keyboard.press("Escape");
    await button(messages.workspaces.pdf.nextPage).click();
    await expect(page.getByText(reader.noReadableText)).toBeInViewport();
    await expect(page).toHaveURL(
      ({ searchParams }) => searchParams.get("pdfPage") === "3",
    );
    await button(reader.originalPage).click();
    await expect(
      page.getByRole("region", { name: reader.readingMode }),
    ).toBeHidden();
    await expect(
      page.locator(`[data-page-id="${fieldId}-page-3"] canvas`),
    ).toBeInViewport();
    await page.reload({ waitUntil: "domcontentloaded" });
    await button(reader.readingMode).click();
    await expect(paragraph).toHaveCSS("font-size", "19px");
    await button(reader.readingSettings).click();
    await expect(button(reader.sepia)).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(button(reader.sepia)).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(button(reader.readingMode)).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  } finally {
    await deleteTestWorkspace(request, matter.id, {
      leave: { page, testInfo },
    });
  }
});
