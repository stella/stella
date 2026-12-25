import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import { readDocumentHistory, readDocumentXml } from "../helpers/docx";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { openVersionHistory } from "../helpers/version-history";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const FILE_NAME = "Supply agreement.docx";
const REDLINE = "Supply agreement redline.docx";
const LABEL = "Agreed payment terms";
const PARTIES = "This agreement binds the supplier and the buyer.";
const INTEREST = "Interest accrues on late payment.";
// "thirty" becomes "fourteen", and one paragraph of five words is new.
const FIRST = [PARTIES, "Payment is due within thirty days."];
const SECOND = [PARTIES, "Payment is due within fourteen days.", INTEREST];
const WORDS = { diffWordsAdded: 6, diffWordsRemoved: 1 };

test(
  "a second version is stored once after a lost reply, named, compared, and its comparison is kept once",
  { tag: CORE_WORKFLOW.compareVersion },
  async ({ page, request }, testInfo) => {
    const workspace = await createTestWorkspace(request, "version-compare");
    try {
      const file = { name: FILE_NAME, mimeType: DOCX_MIME_TYPE };
      const first = await docxWithParagraphs(FIRST);
      const second = await docxWithParagraphs(SECOND);
      const { entityId, fieldId } = await apiUploadDocx(
        request,
        workspace.id,
        workspace.filePropertyId,
        { ...file, buffer: first },
      );
      const history = async () =>
        await readDocumentHistory(
          request,
          `/entities/${workspace.id}/entity/${entityId}`,
        );
      const [v1] = (await history()).versions;
      if (v1 === undefined) {
        panic("The uploaded document has no version");
      }

      const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
      const current = (version: number) =>
        pane.getByRole("button", {
          name: new RegExp(`^v${String(version)}\\s+Current`, "u"),
        });
      const openHistory = async () => {
        await openSavedView(page, "Table", ready);
        await page
          .getByRole("button", { exact: true, name: FILE_NAME })
          .filter({ hasText: FILE_NAME })
          .click(ready);
        await openVersionHistory(page, ready);
      };
      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await openHistory();
      await expect(current(1)).toBeVisible(ready);

      // The version is stored through the real endpoint; only the first reply
      // is dropped. The page must ask about the same upload again.
      const uploads = `/v1/uploads/${workspace.id}/`;
      const sent: string[] = [];
      page.on("request", (outgoing) => {
        const { pathname } = new URL(outgoing.url());
        if (outgoing.method() === "POST" && pathname.startsWith(uploads)) {
          sent.push(pathname.slice(uploads.length));
        }
      });
      let replyLost = false;
      await page.route(
        ({ pathname }) =>
          pathname.startsWith(uploads) && pathname.endsWith("/finalize"),
        async (route) => {
          if (replyLost || route.request().method() !== "POST") {
            await route.fallback();
            return;
          }
          replyLost = true;
          const stored = await route.fetch(ready);
          expect(stored.ok()).toBe(true);
          await route.abort("connectionreset");
        },
      );
      const chooser = page.waitForEvent("filechooser", ready);
      await pane
        .getByRole("button", { exact: true, name: "Upload new version" })
        .click(ready);
      await (await chooser).setFiles({ ...file, buffer: second });
      await expect(
        current(2),
        "the stored version appears after the lost reply",
      ).toBeVisible(ready);
      expect(replyLost).toBe(true);
      // Live updates can show the version before the page has asked again.
      await expect
        .poll(() => sent.length, {
          ...ready,
          message: "the page asks about the stored upload once more",
        })
        .toBe(3);
      const [reserved, ...finalized] = sent;
      expect(reserved).toBe("presign");
      expect(new Set(finalized).size).toBe(1);
      await expect(page.getByText("Version upload failed")).toHaveCount(0);

      // The words are counted after the upload has been answered.
      await expect
        .poll(async () => {
          const [newest] = (await history()).versions;
          return newest;
        }, ready)
        .toMatchObject({ versionNumber: 2, ...WORDS });

      await current(2).click({ ...ready, button: "right" });
      const label = page.getByPlaceholder("Label", { exact: true });
      await label.fill(LABEL, ready);
      await label.press("Enter");
      const expectNamedVersion = async () => {
        await expect(current(2)).toContainText(LABEL, ready);
        await expect(current(2)).toContainText(`+${WORDS.diffWordsAdded}`);
        await expect(current(2)).toContainText(`−${WORDS.diffWordsRemoved}`);
      };
      await expectNamedVersion();
      await expect(label).toBeHidden(ready);

      const added = pane.getByText(INTEREST).filter({ visible: true });
      await expect(added).toHaveCount(0);
      await pane
        .getByRole("button", { exact: true, name: "Show diff" })
        .click(ready);
      await expect(added).toHaveCount(1, ready);

      const compare = pane.getByRole("button", {
        exact: true,
        name: "Compare",
      });
      await compare.click(ready);
      await expect(
        pane.getByRole("heading", { name: "Compare document versions" }),
      ).toBeVisible(ready);
      await compare.click(ready);
      await expect(
        pane.getByRole("heading", { name: "Comparison ready" }),
      ).toBeVisible(ready);
      await expect(pane.getByText("Verified comparison")).toBeVisible();
      await expect(pane.getByText("2 changes")).toBeVisible();
      await expect(pane.getByText("Replaced text")).toBeVisible();
      await expect(pane.getByText("Inserted text")).toBeVisible();

      // The comparison is kept, but the person never gets the first reply.
      let savedReplyLost = false;
      const comparePath = `/v1/documents/${workspace.id}/document/${entityId}/compare`;
      await page.route(
        ({ pathname }) => pathname.replace(/\/$/u, "") === comparePath,
        async (route) => {
          if (savedReplyLost || route.request().method() !== "POST") {
            await route.fallback();
            return;
          }
          const reply = await route.fetch(ready);
          expect(reply.ok()).toBe(true);
          await route.abort("connectionreset");
          savedReplyLost = true;
        },
      );
      const save = pane.getByRole("button", {
        exact: true,
        name: "Save comparison",
      });
      await save.click(ready);
      await expect(
        pane.getByText(
          "Network error. Please check your internet connection and try again.",
          { exact: true },
        ),
        "the person hears that the reply is missing",
      ).toBeVisible(ready);
      expect(savedReplyLost).toBe(true);
      // The first save already stored the comparison: only its own reply tells
      // that the repeated one is done.
      const [repeated] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") ===
              comparePath,
          ready,
        ),
        save.click(ready),
      ]);
      expect(repeated.ok()).toBe(true);
      await expect
        .poll(
          async () =>
            (await history()).versions.map(
              ({ file: stored, versionNumber }) => [
                versionNumber,
                stored?.fileName,
              ],
            ),
          { ...ready, message: "the repeated save keeps one comparison" },
        )
        .toEqual([
          [3, REDLINE],
          [2, FILE_NAME],
          [1, FILE_NAME],
        ]);
      await expect(save).toBeHidden(ready);

      await page.reload({ waitUntil: "domcontentloaded" });
      await openHistory();
      await expectNamedVersion();

      const saved = await history();
      expect(saved.versions).toHaveLength(3);
      const [comparison, v2, kept] = saved.versions;
      if (!comparison?.file || !v2?.file) {
        panic("The comparison or the second version has no file");
      }
      const redline = await readDocumentXml(
        await apiDownloadFileField(
          request,
          workspace.id,
          comparison.file.fieldId,
        ),
      );
      expect(redline).toMatch(/<w:del\b.*thirty/su);
      expect(redline).toMatch(/<w:ins\b.*fourteen/su);
      expect(v2).toMatchObject({ versionNumber: 2, label: LABEL, ...WORDS });
      expect(saved.currentVersionId).toBe(v2.id);
      expect(kept).toMatchObject({
        id: v1.id,
        versionNumber: 1,
        label: v1.label,
        file: { fieldId },
      });
      for (const [id, expected] of [
        [v2.file.fieldId, second],
        [fieldId, first],
      ] as const) {
        const bytes = await apiDownloadFileField(request, workspace.id, id);
        expect(bytes.equals(expected), `Stored DOCX field ${id}`).toBe(true);
      }
    } finally {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  },
);
