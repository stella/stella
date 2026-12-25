import type { Locator, Page } from "@playwright/test";
import { panic } from "better-result";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { apiDownloadFileField, apiPost, apiUploadDocx } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { readOrganizationSession } from "../helpers/member-test";
import { dropNativeFiles, nextFrames } from "../helpers/native-file-drop";
import { closeNotice } from "../helpers/notice";
import { storedObjectStatus } from "../helpers/object-storage";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type Tree = ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const FOLDER = "Closing documents";
const SUBFOLDER = "Signed";
const AGREEMENT = "Supply agreement.docx";
const MINUTES = "Board minutes.docx";
const PLAN = "Site plan.pdf";
const TRANSFER = "Share transfer.docx";
const GROUP = "Transfer set";
const NEIGHBOUR = "Engagement terms.docx";

/** Every folder and file of a matter by its path, with the stored file. */
const pathsOf = ({ items }: Tree) => {
  const byId = new Map(
    items.map((item) => {
      const file = item.fields.find(({ content }) => content.type === "file");
      const stored =
        file?.content.type === "file"
          ? { fieldId: file.id, fileId: file.content.id }
          : null;
      const name =
        file?.content.type === "file" ? file.content.fileName : item.name;
      return [item.entityId, { ...item, stored, name: name ?? "" }];
    }),
  );
  const pathOf = (entityId: string): string => {
    const item = byId.get(entityId) ?? panic("The tree misses a parent folder");
    return item.parentId === null
      ? item.name
      : `${pathOf(item.parentId)}/${item.name}`;
  };
  // A list, since two files of one name in one folder must stay two.
  return [...byId].map(
    ([entityId, { stored }]) =>
      [pathOf(entityId), { entityId, stored }] as const,
  );
};

/** Drags one row of the Files view onto a folder's row with the mouse. */
const dragRow = async (page: Page, name: Locator, folder: Locator) => {
  const centre = async (row: Locator) => {
    const box = await row.boundingBox();
    if (box === null) {
      panic("The Files view does not draw the row");
    }
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };
  const [x, y] = await centre(name);
  await page.mouse.move(x, y);
  await page.mouse.down();
  // A native drag starts only after the pressed pointer has moved a little.
  await page.mouse.move(x + 10, y + 4, { steps: 5 });
  await nextFrames(page);
  // A person aims at the folder where it stands while the row is held.
  const [targetX, targetY] = await centre(folder);
  await page.mouse.move(targetX, targetY, { steps: 20 });
  await nextFrames(page);
  await page.mouse.move(targetX + 1, targetY);
  await page.mouse.up();
};

test(
  "a folder is uploaded, tidied, copied once after a lost reply and downloaded",
  { tag: CORE_WORKFLOW.organizeFiles },
  async ({ page, request }, testInfo) => {
    const { session } = await readOrganizationSession(request);
    const matter = await createTestWorkspace(request, "organize-files");
    const archive = await createTestWorkspace(request, "organize-files-copy");
    try {
      const contents = new Map([
        [`${FOLDER}/${AGREEMENT}`, await docxWithParagraphs(["Supply terms."])],
        [`${FOLDER}/${MINUTES}`, await docxWithParagraphs(["Board minutes."])],
        [
          `${FOLDER}/${PLAN}`,
          await readFile(
            new URL(
              "../../src/routes/dev/-components/page-crop.pdf",
              import.meta.url,
            ),
          ),
        ],
        [
          `${FOLDER}/${SUBFOLDER}/${TRANSFER}`,
          await docxWithParagraphs(["Share transfer."]),
        ],
      ]);
      const contentOf = (file: string) =>
        contents.get(file) ?? panic("The dropped folder misses a file");
      const disk = testInfo.outputPath("disk");
      await mkdir(path.join(disk, FOLDER, SUBFOLDER), { recursive: true });
      for (const [file, bytes] of contents) {
        await writeFile(path.join(disk, file), bytes);
      }
      const neighbourBytes = await docxWithParagraphs(["Engagement terms."]);
      const neighbour = await apiUploadDocx(
        request,
        matter.id,
        matter.filePropertyId,
        {
          name: NEIGHBOUR,
          mimeType: DOCX_MIME_TYPE,
          buffer: neighbourBytes,
        },
      );
      const list = async (workspaceId: string) =>
        pathsOf(
          await apiPost<Tree>(
            request,
            `/entities/${workspaceId}/filesystem-tree`,
            {},
          ),
        );
      const read = async (workspaceId: string) =>
        new Map(await list(workspaceId));
      const expectPaths = async (
        workspaceId: string,
        expected: string[],
        message = "the matter holds exactly these folders and files",
      ) => {
        await expect
          .poll(
            async () =>
              (await list(workspaceId))
                .map(([filePath]) => filePath)
                .toSorted(),
            { message, timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS },
          )
          .toEqual(expected.toSorted());
      };

      const shell = page.locator('[data-slot="workspace-shell-content"]');
      const fileRow = (name: string) => shell.getByTitle(name, { exact: true });
      // A folder's name is plain text; only a file's name carries a title.
      const folderRow = (name: string) =>
        shell.getByText(name, { exact: true });
      const openFiles = async () => {
        await openSavedView(page, "Files", ready);
        await expect(fileRow(NEIGHBOUR)).toBeVisible(ready);
      };
      const chooseAction = async (row: Locator, action: string) => {
        await row.click({ ...ready, button: "right" });
        await page
          .getByRole("menuitem", { exact: true, name: action })
          .click(ready);
      };
      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await openFiles();

      // The page sends each file to the store itself; that names the store.
      const sentFile = page.waitForRequest(
        (outgoing) =>
          outgoing.method() === "PUT" &&
          /\/tmp\/[^/]+$/u.test(new URL(outgoing.url()).pathname),
        ready,
      );
      const area = await shell.boundingBox();
      if (area === null) {
        panic("The Files view has no size");
      }
      await dropNativeFiles(
        page,
        { x: area.x + area.width / 2, y: area.y + area.height - 16 },
        {
          dragOperationsMask: 1,
          files: [path.join(disk, FOLDER)],
          items: [],
        },
      );
      const store = new URL((await sentFile).url());
      const bucket =
        store.pathname.split("/").at(1) ?? panic("The store names no bucket");
      await expectPaths(matter.id, [
        NEIGHBOUR,
        FOLDER,
        `${FOLDER}/${SUBFOLDER}`,
        ...contents.keys(),
      ]);
      await expect(folderRow(FOLDER)).toBeVisible(ready);
      // A freshly opened Files view shows every folder open.
      await page.reload({ waitUntil: "domcontentloaded" });
      await openFiles();
      await expect(folderRow(SUBFOLDER)).toBeVisible(ready);
      for (const name of [AGREEMENT, MINUTES, PLAN, TRANSFER]) {
        await expect(fileRow(name)).toBeVisible(ready);
      }

      for (const name of [AGREEMENT, PLAN]) {
        await dragRow(page, fileRow(name), folderRow(SUBFOLDER));
        await expect
          .poll(async () => {
            const tree = await read(matter.id);
            return tree.has(`${FOLDER}/${SUBFOLDER}/${name}`);
          }, ready)
          .toBe(true);
        // On the screen it stands as deep as the file already in that folder.
        await expect
          .poll(async () => {
            const [moving, inside] = await Promise.all([
              fileRow(name).boundingBox(),
              fileRow(TRANSFER).boundingBox(),
            ]);
            return moving !== null && moving.x === inside?.x;
          }, ready)
          .toBe(true);
      }
      const moved = await read(matter.id);
      const agreement =
        moved.get(`${FOLDER}/${SUBFOLDER}/${AGREEMENT}`)?.stored ??
        panic("The moved agreement has no file");

      // The copy is made through the real endpoint; only the first reply is
      // dropped. Repeating the copy must answer with the one already made.
      let replyLost = false;
      await page.route(
        ({ pathname }) =>
          pathname.replace(/\/$/u, "") ===
          `/v1/entities/${matter.id}/copy-to-workspace`,
        async (route) => {
          if (replyLost || route.request().method() !== "POST") {
            await route.fallback();
            return;
          }
          replyLost = true;
          const copied = await route.fetch(ready);
          expect(copied.ok()).toBe(true);
          await route.abort("connectionreset");
        },
      );
      await chooseAction(fileRow(AGREEMENT), "Copy/Move to Matter");
      const dialog = page.getByRole("dialog", { name: "Copy to Matter" });
      await dialog.getByRole("searchbox").fill(archive.name, ready);
      await dialog
        .getByRole("button", { exact: true, name: archive.name })
        .click(ready);
      const copy = dialog.getByRole("button", { exact: true, name: "Copy" });
      await copy.click(ready);
      await expect.poll(() => replyLost, ready).toBe(true);
      const replyMissing = page.getByRole("heading", {
        name: /^Network error\./u,
      });
      await expect(replyMissing).toBeVisible(ready);
      await expect(copy).toBeEnabled(ready);
      // The notice can lie over the button that copies again.
      await closeNotice(page, replyMissing, ready);
      await copy.click(ready);
      await expect(
        page.getByText("Copied to Matter", { exact: true }),
      ).toBeVisible(ready);
      await expect(dialog).toBeHidden(ready);
      await expectPaths(
        archive.id,
        [AGREEMENT],
        "the repeated copy makes one file",
      );

      const object = new URL(
        `/${bucket}/${session.activeOrganizationId}/${matter.id}/${agreement.fileId}.docx`,
        store.origin,
      );
      expect(await storedObjectStatus(request, object)).toBe(200);
      await chooseAction(fileRow(AGREEMENT), "Delete");
      await page
        .getByRole("alertdialog", { name: "Delete item" })
        .getByRole("button", { exact: true, name: "Delete" })
        .click(ready);
      // The file goes only after the time to undo has passed.
      await expect(
        page.getByText(`Deleted: ${AGREEMENT}`, { exact: true }),
      ).toBeVisible(ready);
      await expect(fileRow(AGREEMENT)).toHaveCount(0, ready);
      const kept = [
        `${FOLDER}/${MINUTES}`,
        `${FOLDER}/${SUBFOLDER}/${PLAN}`,
        `${FOLDER}/${SUBFOLDER}/${TRANSFER}`,
      ];
      const expected = [NEIGHBOUR, FOLDER, `${FOLDER}/${SUBFOLDER}`, ...kept];
      await expectPaths(matter.id, expected);
      await expect
        .poll(async () => await storedObjectStatus(request, object), {
          message: "the deleted file leaves the object store",
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
        })
        .toBe(404);

      // The copy is a file of its own.
      const copied =
        (await read(archive.id)).get(AGREEMENT)?.stored ??
        panic("The copy has no file");
      const copiedBytes = await apiDownloadFileField(
        request,
        archive.id,
        copied.fieldId,
      );
      expect(copiedBytes.equals(contentOf(`${FOLDER}/${AGREEMENT}`))).toBe(
        true,
      );

      const downloading = page.waitForEvent("download", ready);
      await chooseAction(folderRow(FOLDER), "Download as ZIP");
      const download = await downloading;
      expect(download.suggestedFilename()).toBe(`${FOLDER}.zip`);
      const zip = await ZipArchive.read(await readFile(await download.path()));
      // The reader lists files; their paths carry the folders.
      expect(zip.paths().toSorted()).toEqual(kept.toSorted());
      const planPath = `${FOLDER}/${SUBFOLDER}/${PLAN}`;
      for (const file of kept) {
        const bytes = await zip.entry(file)?.bytes();
        const original = file === planPath ? `${FOLDER}/${PLAN}` : file;
        expect(
          bytes !== undefined && Buffer.from(bytes).equals(contentOf(original)),
          `${file} in the archive`,
        ).toBe(true);
      }

      // Two files of one folder go together into a new folder inside it.
      await fileRow(PLAN).click(ready);
      await fileRow(TRANSFER).click({ ...ready, modifiers: ["ControlOrMeta"] });
      await chooseAction(fileRow(TRANSFER), "New folder");
      const folderName = shell.getByRole("textbox", {
        exact: true,
        name: "Name",
      });
      await expect(folderName).toHaveValue("New folder", ready);
      await folderName.fill(GROUP);
      await folderName.press("Enter");
      await expect(folderRow(GROUP)).toBeVisible(ready);
      const grouped = [
        NEIGHBOUR,
        FOLDER,
        `${FOLDER}/${SUBFOLDER}`,
        `${FOLDER}/${MINUTES}`,
        `${FOLDER}/${SUBFOLDER}/${GROUP}`,
        `${FOLDER}/${SUBFOLDER}/${GROUP}/${PLAN}`,
        `${FOLDER}/${SUBFOLDER}/${GROUP}/${TRANSFER}`,
      ];
      await expectPaths(
        matter.id,
        grouped,
        "the selected files move into their new folder",
      );

      await page.reload({ waitUntil: "domcontentloaded" });
      await openFiles();
      for (const name of [FOLDER, SUBFOLDER, GROUP]) {
        await expect(folderRow(name)).toBeVisible(ready);
      }
      for (const name of [MINUTES, PLAN, TRANSFER]) {
        await expect(fileRow(name)).toBeVisible(ready);
      }
      await expect(fileRow(AGREEMENT)).toHaveCount(0);
      await expectPaths(matter.id, grouped);
      const untouched = (await read(matter.id)).get(NEIGHBOUR);
      expect(untouched).toEqual({
        entityId: neighbour.entityId,
        stored: { fieldId: neighbour.fieldId, fileId: neighbour.fileId },
      });
      const bytes = await apiDownloadFileField(
        request,
        matter.id,
        neighbour.fieldId,
      );
      expect(bytes.equals(neighbourBytes)).toBe(true);
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
      await deleteTestWorkspace(request, archive.id);
    }
  },
);
