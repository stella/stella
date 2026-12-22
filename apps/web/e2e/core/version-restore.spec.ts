import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDownloadFileField,
  apiUploadDocx,
  apiUploadDocxVersion,
} from "../helpers/api";
import {
  findFileFieldForProperty,
  readDocumentHistory,
  readEntity,
} from "../helpers/docx";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

test(
  "making an earlier version current preserves both files and reopens the restored copy",
  { tag: CORE_WORKFLOW.restore },
  async ({ page, request }, testInfo) => {
    const workspace = await createTestWorkspace(request, "version-restore");
    try {
      const file = { name: "Engagement terms.docx", mimeType: DOCX_MIME_TYPE };
      const original = await readFile(
        path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
      );
      const revision = await readFile(
        path.resolve(import.meta.dirname, "../fixtures/template-fit.docx"),
      );
      expect(original.equals(revision)).toBe(false);
      const { entityId, fieldId } = await apiUploadDocx(
        request,
        workspace.id,
        workspace.filePropertyId,
        { ...file, buffer: original },
      );
      await apiUploadDocxVersion(request, {
        workspaceId: workspace.id,
        entityId,
        file: { ...file, buffer: revision },
      });

      const entityPath = `/entities/${workspace.id}/entity/${entityId}`;
      const before = await readDocumentHistory(request, entityPath);
      expect(before.versions).toHaveLength(2);
      const [v2, v1] = before.versions;
      if (!v1?.file || !v2?.file) {
        panic("Expected both uploaded versions to have files");
      }
      expect(v1.versionNumber).toBe(1);
      expect(v2.versionNumber).toBe(2);
      expect(v1.file.fieldId).toBe(fieldId);
      expect(before.currentVersionId).toBe(v2.id);

      const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
      const originalText = "Stella E2E test document.";
      const revisionText = "E2E page fit document.";
      const open = async ({
        present,
        absent,
      }: {
        present: string;
        absent: string;
      }) => {
        await openSavedView(page, "Table", ready);
        await page
          .getByRole("button", { exact: true, name: file.name })
          .filter({ hasText: file.name })
          .click(ready);
        await expect
          .poll(async () => {
            const runs = await pane
              .locator(".layout-run-text:visible")
              .allTextContents();
            const text = runs.join("").replace(/\s+/gu, " ");
            return {
              present: text.includes(present),
              absent: text.includes(absent),
            };
          }, ready)
          .toEqual({ present: true, absent: false });
      };
      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await open({ present: revisionText, absent: originalText });
      const bar = pane.locator('[data-slot="inspector-facet-bar"]:visible');
      const history = bar.getByRole("tab", { name: "Version history" });
      const overflow = bar.locator(
        '[data-slot="inspector-facet-overflow-trigger"]',
      );
      await history.or(overflow).first().click(ready);
      const menu = page.getByRole("menuitem", { name: "Version history" });
      const currentVersion = pane.getByRole("button", {
        name: /^v2\s+Current/u,
      });
      await expect(menu.or(currentVersion).first()).toBeVisible(ready);
      if (await menu.isVisible()) {
        await menu.click(ready);
      }
      await expect(currentVersion).toBeVisible(ready);
      await pane
        .getByRole("button", { name: /^v1\b/u })
        .click({ ...ready, button: "right" });
      const [restored] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname ===
              `/v1${entityPath}/versions/${v1.id}/restore`,
          ready,
        ),
        page
          .getByRole("menuitem", { name: "Make current", exact: true })
          .click(ready),
      ]);
      expect(restored.ok()).toBe(true);
      const receipt: unknown = await restored.json();
      await expect(
        pane.getByRole("button", { name: /^v3\s+Current/u }),
      ).toBeVisible(ready);
      await expect(currentVersion).toBeHidden(ready);
      await pane
        .locator('[data-slot="inspector-panel-header"]')
        .getByRole("button", { name: "Close", exact: true })
        .click(ready);
      await expect(bar).toBeHidden(ready);
      await page.reload({ waitUntil: "domcontentloaded" });
      await open({ present: originalText, absent: revisionText });

      const after = await readDocumentHistory(request, entityPath);
      const v3 = after.versions.at(0) ?? panic("Missing restored version");
      expect(after.currentVersionId).toBe(v3.id);
      expect(v3.versionNumber).toBe(3);
      expect(receipt).toMatchObject({ versionId: v3.id, versionNumber: 3 });
      expect(after.versions).toHaveLength(3);
      expect(after.versions.slice(1)).toMatchObject(
        before.versions.map((version) => ({
          id: version.id,
          versionNumber: version.versionNumber,
          file: { fieldId: version.file?.fieldId },
        })),
      );
      expect([v1.id, v2.id]).not.toContain(v3.id);
      const current =
        findFileFieldForProperty(
          await readEntity(request, workspace.id, entityId),
          workspace.filePropertyId,
        ) ?? panic("Missing current document");
      expect(v3.file?.fieldId).toBe(current.id);
      expect([fieldId, v2.file.fieldId]).not.toContain(current.id);
      for (const [id, expected] of [
        [current.id, original],
        [v2.file.fieldId, revision],
        [fieldId, original],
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
