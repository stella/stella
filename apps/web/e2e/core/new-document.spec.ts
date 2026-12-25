import { panic } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiUploadDocx,
} from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentHistory,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { closeNotice } from "../helpers/notice";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type Tree = ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">;
type ViewList = ApiOk<"v1/views/:workspaceId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const DOCUMENT = "Escrow agreement";
const FILE = `${DOCUMENT}.docx`;
const STARTING_TEXT = "Parties to the agreement";

const createdSchema = v.object({ entityId: v.string(), fieldId: v.string() });

test(
  "a new document keeps its settings through a failed create and opens with its starting text",
  { tag: CORE_WORKFLOW.newDocument },
  async ({ page, request }, testInfo) => {
    const matter = await createTestWorkspace(request, "new-document");
    try {
      // An empty matter shows the upload prompt in place of the Add menu.
      const neighbour = await apiUploadDocx(
        request,
        matter.id,
        matter.filePropertyId,
        {
          name: "Background note.docx",
          mimeType: DOCX_MIME_TYPE,
          buffer: await docxWithParagraphs(["Background."]),
        },
      );
      const views = await apiGet<ViewList>(request, `/views/${matter.id}`);
      const files =
        views.find(
          (view) => "layout" in view && view.layout.type === "filesystem",
        ) ?? panic("Matter has no Files view");
      const createPath = `/v1/entities/${matter.id}/blank-document`;
      const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
      const expectStartingText = async () => {
        await expect
          .poll(
            async () =>
              (await pane.locator(".layout-run-text:visible").allTextContents())
                .join("")
                .replace(/\s+/gu, " "),
            { ...ready, message: "the document opens with its starting text" },
          )
          .toContain(STARTING_TEXT);
      };

      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(`/workspaces/${matter.id}/${files.id}`, {
        waitUntil: "domcontentloaded",
      });
      await page
        .getByRole("button", { name: "Add", exact: true })
        .first()
        .click(ready);
      await page
        .getByRole("menuitem", { name: "New DOCX document", exact: true })
        .click(ready);
      const composer = page.getByRole("dialog", { name: "New DOCX document" });
      const name = composer.getByRole("textbox", { name: "Name", exact: true });
      await name.fill(DOCUMENT, ready);
      await composer
        .getByRole("button", { name: "Customize", exact: true })
        .click(ready);
      const startingText = composer.getByRole("combobox", {
        name: "Starting text",
      });
      await startingText.click(ready);
      await page
        .getByRole("option", { name: "Agreement", exact: true })
        .click(ready);
      const create = composer.getByRole("button", {
        name: "Create",
        exact: true,
      });

      // The connection drops before the request reaches the API.
      let dropped = 0;
      await page.route(
        ({ pathname }) => pathname.replace(/\/$/u, "") === createPath,
        async (route) => {
          if (dropped > 0) {
            await route.fallback();
            return;
          }
          dropped += 1;
          await route.abort("connectionreset");
        },
      );
      await create.click(ready);
      await expect.poll(() => dropped, ready).toBe(1);
      // The notice lies over the button that creates the document.
      const failure = page.getByRole("heading", { name: /^Network error\./u });
      await expect(failure).toBeVisible(ready);
      await closeNotice(page, failure, ready);
      await expect(create).toBeEnabled(ready);
      await expect(name, "a failed create keeps the name").toHaveValue(
        DOCUMENT,
      );
      await expect(startingText).toContainText("Agreement");

      const [reply] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") === createPath,
          ready,
        ),
        create.click(ready),
      ]);
      expect(reply.ok()).toBe(true);
      const created = v.parse(createdSchema, await reply.json());
      await expect(composer).toBeHidden(ready);
      await expectStartingText();

      await pane
        .locator('[data-slot="inspector-panel-header"]')
        .getByRole("button", { name: "Close", exact: true })
        .click(ready);
      await expect(
        pane.locator('[data-slot="inspector-facet-bar"]'),
      ).toBeHidden(ready);
      await page.reload({ waitUntil: "domcontentloaded" });
      await openSavedView(page, "Table", ready);
      await page
        .getByRole("button", { name: FILE, exact: true })
        .filter({ hasText: FILE })
        .click(ready);
      await expectStartingText();

      const { items } = await apiPost<Tree>(
        request,
        `/entities/${matter.id}/filesystem-tree`,
        {},
      );
      expect(
        items.map(({ entityId }) => entityId).toSorted(),
        "the matter holds one new document",
      ).toEqual([neighbour.entityId, created.entityId].toSorted());
      const file =
        findFileFieldForProperty(
          await readEntity(request, matter.id, created.entityId),
          matter.filePropertyId,
        ) ?? panic("The new document has no file");
      expect(file.id).toBe(created.fieldId);
      const { versions } = await readDocumentHistory(
        request,
        `/entities/${matter.id}/entity/${created.entityId}`,
      );
      expect(versions, "opening a document stores no version").toHaveLength(1);
      expect(
        plainDocumentText(
          await readDocumentXml(
            await apiDownloadFileField(request, matter.id, file.id),
          ),
        ),
        "the stored file holds the starting text",
      ).toContain(STARTING_TEXT);
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
    }
  },
);
