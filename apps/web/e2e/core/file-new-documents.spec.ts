import { panic } from "better-result";
import { writeFile } from "node:fs/promises";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { apiGet, apiPost, apiUploadDocx } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { dropNativeFiles } from "../helpers/native-file-drop";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type Tree = ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">;
type Matter = ApiOk<"v1/workspaces/:workspaceId", "get">;
type Settings = ApiOk<"v1/organization-settings", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const PATTERN = "{date}_{docType}_{title}";
const OLDER = "Old notes.docx";
const FOLDER = "Invoices";
const DAYS_SINCE_FIRST = 9;
const DAYS_SINCE_SECOND = 5;

const dayBefore = (days: number) =>
  Temporal.Now.plainDateISO("UTC").subtract({ days }).toString();

test(
  "new files are named after what they say and sorted into folders by their descriptions",
  { tag: CORE_WORKFLOW.fileNewDocuments },
  async ({ page, request }, testInfo) => {
    const arrivals = [
      {
        date: dayBefore(DAYS_SINCE_FIRST),
        scan: "scan-1.docx",
        title: "Oak boards for the workshop",
        type: "Invoice",
      },
      {
        date: dayBefore(DAYS_SINCE_SECOND),
        scan: "scan-2.docx",
        title: "Repair of the band saw",
        type: "Invoice",
      },
      {
        date: dayBefore(DAYS_SINCE_FIRST),
        scan: "scan-3.docx",
        title: "Lease of the timber yard",
        type: "Contract",
      },
    ].map((file) => ({
      ...file,
      name: `${file.date}_${file.type}_${file.title}.docx`,
    }));
    const invoices = arrivals.filter(({ type }) => type === "Invoice");
    const others = arrivals.filter(({ type }) => type !== "Invoice");

    const matter = await createTestWorkspace(request, "timber-yard");
    // A file from before keeps the name it came with.
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: OLDER,
      mimeType: DOCX_MIME_TYPE,
      buffer: await docxWithParagraphs([
        "Call the timber merchant about the delivery on Monday morning.",
      ]),
    });

    /** Every folder and file of the matter by its path. */
    const paths = async () => {
      const { items } = await apiPost<Tree>(
        request,
        `/entities/${matter.id}/filesystem-tree`,
        {},
      );
      const byId = new Map(
        items.map((item) => {
          const file = item.fields.find(
            ({ content }) => content.type === "file",
          );
          const name =
            file?.content.type === "file" ? file.content.fileName : item.name;
          return [item.entityId, { name, parentId: item.parentId }];
        }),
      );
      const pathOf = (entityId: string): string => {
        const { name, parentId } =
          byId.get(entityId) ?? panic("The tree misses a parent folder");
        return parentId === null
          ? String(name)
          : `${pathOf(parentId)}/${String(name)}`;
      };
      return [...byId.keys()].map(pathOf).toSorted();
    };

    // 1. The firm chooses how new files are named.
    await page.goto("/settings/organization/matter-numbering", {
      waitUntil: "commit",
    });
    const pattern = page.getByRole("textbox", {
      name: "Name pattern",
      exact: true,
    });
    await pattern.fill(PATTERN, ready);
    const save = page.getByRole("button", {
      name: "Save changes",
      exact: true,
    });
    await save.click(ready);
    await expect
      .poll(
        async () =>
          (await apiGet<Settings>(request, "/organization-settings"))
            .documentNamePattern,
        ready,
      )
      .toBe(PATTERN);
    await page.reload({ waitUntil: "commit" });
    await expect(pattern).toHaveValue(PATTERN, ready);

    // 2. The matter opts in, and three scans are dropped into it.
    const shell = page.locator('[data-slot="workspace-shell-content"]');
    const fileRow = (name: string) => shell.getByTitle(name, { exact: true });
    const openFiles = async () => {
      await openSavedView(page, "Files", ready);
      await expect(fileRow(OLDER)).toBeVisible(ready);
    };
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openFiles();
    const matterInfo = page.getByRole("button", {
      name: "Matter info",
      exact: true,
    });
    await matterInfo.click(ready);
    const renames = page.getByRole("checkbox", {
      name: "Rename new uploads",
      exact: true,
    });
    await renames.click(ready);
    await expect(renames).toBeChecked(ready);
    await expect
      .poll(
        async () =>
          (await apiGet<Matter>(request, `/workspaces/${matter.id}`))
            .documentNamingEnabled,
        ready,
      )
      .toBe(true);

    const disk = arrivals.map(({ scan }) => testInfo.outputPath(scan));
    for (const [index, { date, title, type }] of arrivals.entries()) {
      await writeFile(
        disk[index] ?? panic("Every scan has a place on the disk"),
        await docxWithParagraphs([
          `${type}: ${title}.`,
          `This document is dated ${date} and was signed in the workshop.`,
        ]),
      );
    }
    const area = await shell.boundingBox();
    if (area === null) {
      panic("The Files view has no size");
    }
    await dropNativeFiles(
      page,
      { x: area.x + area.width / 2, y: area.y + area.height - 16 },
      { dragOperationsMask: 1, files: disk, items: [] },
    );
    await expect
      .poll(paths, {
        message: "each new file is named after its own text",
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
      })
      .toEqual([OLDER, ...arrivals.map(({ name }) => name)].toSorted());
    for (const { name } of arrivals) {
      await expect(
        fileRow(name),
        "the open list shows the new name",
      ).toBeVisible(ready);
    }

    // 3. Folders are suggested. No answer arrives, the app's own repeats
    // included, until the person has read the message.
    let connected = false;
    let repliesLost = 0;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") ===
        `/v1/entities/${matter.id}/organize-suggestions`,
      async (route) => {
        if (connected || route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
        repliesLost += 1;
      },
    );
    await page
      .getByRole("button", { name: "Organize files", exact: true })
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "Organize files" });
    await dialog
      .getByRole("button", { name: "Generate AI suggestions", exact: true })
      .click(ready);
    await expect(
      dialog.getByText(
        "AI suggestions could not be generated. Check AI configuration and try again.",
        { exact: true },
      ),
      "the person hears that no suggestion came",
    ).toBeVisible(ready);
    expect(repliesLost).toBeGreaterThan(0);
    connected = true;
    await dialog
      .getByRole("button", { name: "Retry", exact: true })
      .click(ready);
    await expect(
      dialog.getByRole("button", { name: FOLDER, exact: true }),
      "the files are grouped by what their descriptions say",
    ).toBeVisible(ready);
    await expect(dialog.getByText(/judged by name only/u)).toHaveCount(0);
    await dialog
      .getByRole("button", { name: "Apply changes", exact: true })
      .click(ready);
    await expect(
      page.getByText("Files organized", { exact: true }),
    ).toBeVisible(ready);
    await expect(dialog).toBeHidden(ready);

    const sorted = [
      OLDER,
      FOLDER,
      ...invoices.map(({ name }) => `${FOLDER}/${name}`),
      ...others.map(({ name }) => name),
    ].toSorted();
    await expect.poll(paths, ready).toEqual(sorted);
    await page.reload({ waitUntil: "commit" });
    await openFiles();
    await expect(shell.getByText(FOLDER, { exact: true })).toBeVisible(ready);
    for (const { name } of arrivals) {
      await expect(fileRow(name)).toBeVisible(ready);
    }
    expect(await paths()).toEqual(sorted);
  },
);
