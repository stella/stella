import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { apiDelete, apiGet, apiPost, apiPut } from "./api";
import type { ApiOk } from "./route-mock";
import { openSavedView } from "./saved-views";
import { createTestWorkspace, deleteTestWorkspace } from "./workspace";

const FOLDER = "a-folder";
export const NESTED = "nested.md";
/** More folders than a low page shows at once. */
export const ROWS = Array.from(
  { length: 16 },
  (_unused, index) => `row-${String(index).padStart(2, "0")}`,
);

type LongTree = {
  /** The scrolling list area whose height must stay fixed across drag and rename. */
  listArea: () => Locator;
  open: () => Promise<void>;
  /** The folder that holds the nested row, or null at the root. */
  parentOfNested: () => Promise<string | null>;
  remove: () => Promise<void>;
  /** Glob matching the rename request for a row in this tree. */
  renameUrl: string;
};

type MakeLongTree = (
  page: Page,
  request: APIRequestContext,
) => Promise<LongTree>;

const longFilesTree: MakeLongTree = async (page, request) => {
  const matter = await createTestWorkspace(request, "long-tree");
  const create = async (name: string, parentId: string | null) => {
    const { entityId } = await apiPut<{ entityId: string }>(
      request,
      `/entities/${matter.id}`,
      { kind: "folder", name, parentId },
    );
    return entityId;
  };
  const nestedId = await create(NESTED, await create(FOLDER, null));
  for (const name of ROWS) {
    await create(name, null);
  }
  return {
    listArea: () => page.locator('[data-slot="filesystem-scroll"]'),
    open: async () => {
      await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await openSavedView(page, "Files");
    },
    parentOfNested: async () => {
      const { items } = await apiPost<
        ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
      >(request, `/entities/${matter.id}/filesystem-tree`, {});
      const nested =
        items.find(({ entityId }) => entityId === nestedId) ??
        panic("The nested row is gone");
      return (
        items.find(({ entityId }) => entityId === nested.parentId)?.name ?? null
      );
    },
    remove: async () => {
      await page.goto("about:blank", { waitUntil: "commit" });
      await deleteTestWorkspace(request, matter.id);
    },
    renameUrl: "**/entities/*/rename",
  };
};

const longSkillTree: MakeLongTree = async (page, request) => {
  const { id } = await apiPost<ApiOk<"v1/skills", "post">>(request, "/skills", {
    body: "Read it.",
    description: "Checks an agreement.",
    name: `Agreement review ${randomUUID().slice(0, 8)}`,
    scope: "private",
  });
  const read = async () =>
    await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `/skills/${id}?state=draft`,
    );
  let { copyVersion } = await read();
  // A skill has a folder only while a file is in it.
  for (const path of [
    `${FOLDER}/${NESTED}`,
    ...ROWS.map((name) => `${name}/inner.md`),
  ]) {
    ({ copyVersion } = await apiPost<
      ApiOk<"v1/skills/:skillId/resources", "post">
    >(request, `/skills/${id}/resources`, {
      content: "Check it.",
      expectedCopyVersion: copyVersion,
      path,
    }));
  }
  return {
    listArea: () => page.locator('[data-slot="skill-editor-scroll"]'),
    open: async () => {
      await page.goto(`/knowledge/tools/skills/${id}`, {
        waitUntil: "commit",
      });
    },
    parentOfNested: async () => {
      const { resources } = await read();
      const { path } =
        resources.find((file) => file.path.endsWith(NESTED)) ??
        panic("The nested row is gone");
      return path === NESTED ? null : path.slice(0, -NESTED.length - 1);
    },
    remove: async () => {
      await apiDelete(request, `/skills/${id}`);
    },
    renameUrl: "**/skills/*/resources/rename",
  };
};

export const LONG_TREES = [
  { name: "the Files view", make: longFilesTree },
  { name: "a skill's files", make: longSkillTree },
];

export const rootDropStrip = (page: Page) =>
  page.locator('[data-slot="file-tree-root-drop"]');

/** A row by the name of its own button, whatever else the row shows. */
export const treeRow = (page: Page, name: string) =>
  page
    .locator('[draggable="true"]')
    .filter({ has: page.getByRole("button", { name }) });

export const nestedRow = (page: Page) => treeRow(page, NESTED);
