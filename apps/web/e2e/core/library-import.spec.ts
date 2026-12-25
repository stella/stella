import { panic } from "better-result";
import * as v from "valibot";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";

type LibraryEdition = ApiOk<"v1/library/editions/:editionId", "get">;
type SectionAnnotations = ApiOk<
  "v1/library/editions/:editionId/sections/:sectionId/annotations",
  "get"
>;

const BOOK_TITLE = "Czech Commercial Lease Commentary";
const SECTION_ONE_SENTENCE =
  "The tenant shall remit monthly rent on the fifth business day of each calendar month to the designated escrow account.";
const ANNOTATION_NOTE = "Confirm escrow account number before signing.";

const BOOK_MARKDOWN = [
  `# ${BOOK_TITLE}`,
  "",
  "## Section 1: Rent Payment Obligations",
  "",
  SECTION_ONE_SENTENCE,
  "",
  "## Section 2: Notice of Termination",
  "",
  "Either party may deliver written termination notice ninety days prior to the renewal date of the commercial lease.",
].join("\n");

test(
  "importing a library work survives an interrupted upload, opens at its section, and preserves an annotation after reload",
  { tag: CORE_WORKFLOW.libraryImport },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const importReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

    await page.goto("/knowledge/library", { waitUntil: "commit" });
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", ready),
      page
        .getByRole("button", { name: "Choose files", exact: true })
        .click(ready),
    ]);
    await chooser.setFiles({
      name: "czech-commercial-lease-commentary.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(BOOK_MARKDOWN, "utf-8"),
    });

    const stagingDialog = page.getByRole("dialog", {
      name: "Import 1 file into Library",
    });
    await expect(stagingDialog).toBeVisible(ready);

    // Interrupt the first commit before it reaches the server, then resume.
    let interruptedOnce = false;
    await page.route(
      (url) =>
        url.pathname.replace(/\/$/u, "") === "/v1/library/imports/commit",
      async (route) => {
        if (route.request().method() !== "POST" || interruptedOnce) {
          await route.fallback();
          return;
        }
        interruptedOnce = true;
        await route.abort("connectionreset");
      },
    );

    const commitButton = stagingDialog.getByRole("button", {
      name: "Import 1 file",
      exact: true,
    });
    await Promise.all([
      page.waitForRequest(
        (req) =>
          req.method() === "POST" &&
          new URL(req.url()).pathname.replace(/\/$/u, "") ===
            "/v1/library/imports/commit",
        ready,
      ),
      commitButton.click(ready),
    ]);
    await expect.poll(() => interruptedOnce, ready).toBe(true);
    // The message lies over the button that sends the import again and holds
    // still while the pointer rests on it, so the reader moves away and lets
    // it go before sending again.
    const failure = page.locator('[data-slot="toast-title"]').filter({
      hasText:
        "Network error. Please check your internet connection and try again.",
    });
    await expect(failure).toBeVisible(ready);
    await page.mouse.move(0, 0);
    await expect(failure).toHaveCount(0, ready);
    await expect(commitButton).toBeEnabled(ready);
    await expect(stagingDialog).toBeVisible(ready);

    const [commitResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            "/v1/library/imports/commit",
        ready,
      ),
      commitButton.click(ready),
    ]);
    expect(commitResponse.ok()).toBe(true);
    const committed = v.parse(
      v.object({
        workId: v.string(),
        editionId: v.string(),
      }),
      await commitResponse.json(),
    );
    await expect(stagingDialog).toBeHidden(ready);

    // Wait for the background import job to mark the edition ready.
    const readEdition = async () =>
      await apiGet<LibraryEdition>(
        request,
        `/library/editions/${committed.editionId}`,
      );
    await expect
      .poll(
        async () => (await readEdition()).revision?.parseStatus,
        importReady,
      )
      .toBe("ready");
    const edition = await readEdition();
    const targetSection =
      edition.sections.find(({ title }) =>
        title.includes("Rent Payment Obligations"),
      ) ??
      edition.sections.at(0) ??
      panic("Imported edition has no sections");

    const sectionUrl = `/knowledge/library/${committed.workId}/${committed.editionId}?section=${targetSection.id}`;
    await page.goto(sectionUrl, { waitUntil: "commit" });
    const passage = page
      .getByText(SECTION_ONE_SENTENCE, { exact: false })
      .first();
    await expect(passage).toBeVisible(ready);

    // Select a phrase in the section to trigger selectionchange and open the floating toolbar.
    await passage.evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let textNode = walker.nextNode();
      while (
        textNode &&
        !(textNode.textContent ?? "").includes("The tenant shall remit")
      ) {
        textNode = walker.nextNode();
      }
      if (!textNode || !textNode.textContent) {
        return;
      }
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(28, textNode.textContent.length));
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });

    const toolbar = page
      .getByRole("toolbar")
      .filter({ has: page.getByRole("button", { name: "Note", exact: true }) });
    await expect(toolbar).toBeVisible(ready);
    await toolbar
      .getByRole("button", { name: "Note", exact: true })
      .click(ready);
    const noteComposer = page.getByRole("toolbar").filter({
      has: page.getByPlaceholder("Write a note on the selected passage…"),
    });
    await noteComposer
      .getByPlaceholder("Write a note on the selected passage…")
      .fill(ANNOTATION_NOTE);
    const [annotationSaved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/library/editions/${committed.editionId}/sections/${targetSection.id}/annotations`,
        ready,
      ),
      noteComposer
        .getByRole("button", { name: "Save", exact: true })
        .click(ready),
    ]);
    expect(annotationSaved.ok()).toBe(true);

    // Reload directly at the section URL and verify the section & note persist.
    await page.reload({ waitUntil: "commit" });
    await expect(passage).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Book details", exact: true })
      .click(ready);
    await page.getByRole("button", { name: /^Notes\b/u }).click(ready);
    await expect(page.getByText(ANNOTATION_NOTE, { exact: true })).toBeVisible(
      ready,
    );
    const annotations = await apiGet<SectionAnnotations>(
      request,
      `/library/editions/${committed.editionId}/sections/${targetSection.id}/annotations`,
    );
    expect(
      annotations.items.some((item) => item.body === ANNOTATION_NOTE),
      "library section annotation must persist after reload",
    ).toBe(true);
    expect((await readEdition()).sections.length).toBeGreaterThanOrEqual(2);
  },
);
