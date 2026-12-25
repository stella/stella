import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";

import { ZipArchive } from "@stll/docx-core/zip";

import { CORE_WORKFLOW } from "../core/workflows";
import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiStatus,
} from "../helpers/api";
import { findFileFieldForProperty, readEntity } from "../helpers/docx";
import { createProfileTestSession } from "../helpers/profile-session";
import type { ApiOk } from "../helpers/route-mock";
import { apiJson, respond } from "../helpers/route-mock";
import { createdTaskId, expectOnlyTask } from "../helpers/task-creation";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const openSearch = async (page: Page, route = "/workspaces") => {
  await page.goto(route, { waitUntil: "commit" });
  await expect(page.locator('[data-slot="sidebar"]')).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  const modifier = await page.evaluate(() =>
    navigator.platform.includes("Mac") ? "Meta" : "Control",
  );
  await page.keyboard.press(`${modifier}+k`);

  const input = page.getByRole("combobox").first();
  await expect(input).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  return input;
};

const assertActionsAboveFold = async (page: Page) => {
  const actionRows = page.locator("[data-command-action-id]");
  await expect(actionRows.first()).toBeVisible();

  const bounds = await Promise.all([
    page.getByRole("listbox").evaluate((list) => {
      const { bottom, top } = list.getBoundingClientRect();
      return {
        bottom,
        top,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight,
      };
    }),
    actionRows.evaluateAll((rows) =>
      rows.map((row) => {
        const { bottom, top } = row.getBoundingClientRect();
        return { bottom, top };
      }),
    ),
  ]);
  const listBounds = bounds[0];
  const rowBounds = bounds[1];
  expect(rowBounds.length).toBeGreaterThan(0);
  expect(listBounds.scrollHeight).toBe(listBounds.clientHeight);
  const lastAction = rowBounds.at(-1);
  expect(lastAction?.bottom).toBeGreaterThan(listBounds.bottom - 32);
  expect(
    rowBounds.every(
      ({ bottom, top }) => top >= listBounds.top && bottom <= listBounds.bottom,
    ),
  ).toBe(true);
};

for (const locale of ["en", "ar"] as const) {
  test.describe(`search actions (${locale})`, () => {
    test.use({ locale });
    let profileSession:
      Awaited<ReturnType<typeof createProfileTestSession>> | undefined;
    test.beforeEach(async ({ page, baseURL }) => {
      profileSession = await createProfileTestSession({
        page,
        label: "search-actions",
        webUrl: baseURL ?? "http://localhost:3000",
        locale,
      });
    });
    test.afterEach(async () => {
      await profileSession?.cleanup();
      profileSession = undefined;
    });

    test("empty search exposes actions without scrolling", async ({ page }) => {
      const input = await openSearch(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      await assertActionsAboveFold(page);
      await expect(input).toHaveValue("");
    });
  });
}

for (const locale of ["en", "ar"] as const) {
  test.describe(`localized action keyboard selection (${locale})`, () => {
    test.use({ locale });
    let profileSession:
      Awaited<ReturnType<typeof createProfileTestSession>> | undefined;
    test.beforeEach(async ({ page, baseURL }) => {
      profileSession = await createProfileTestSession({
        page,
        label: "search-actions",
        webUrl: baseURL ?? "http://localhost:3000",
        locale,
      });
    });
    test.afterEach(async () => {
      await profileSession?.cleanup();
      profileSession = undefined;
    });

    test("remains keyboard selectable after clearing a query", async ({
      page,
    }) => {
      const input = await openSearch(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      const newMatterRow = page.locator(
        '[data-search-empty-row][data-command-action-id="new-matter"]',
      );
      await expect(newMatterRow).toBeVisible();
      const title =
        (await newMatterRow.locator("span").first().textContent())?.trim() ??
        "";
      expect(title).not.toBe("");

      await input.fill(title);
      await expect(newMatterRow).toHaveCount(0);
      await input.clear();
      await expect(newMatterRow).toBeVisible();
      await newMatterRow.focus();
      await expect(newMatterRow).toBeFocused();
      await newMatterRow.press("Enter");

      await expect(
        page.getByRole("heading", { name: title, exact: true }),
      ).toBeVisible();
    });
  });
}

test("new-chat action returns after clearing a query and opens an inspector chat", async ({
  page,
}) => {
  const input = await openSearch(page, "/chat");
  const actionRow = page.locator(
    '[data-search-empty-row][data-command-action-id="new-chat"]',
  );
  await expect(actionRow).toBeVisible();
  const title =
    (await actionRow.locator("span").first().textContent())?.trim() ?? "";
  expect(title).not.toBe("");

  await input.fill(title);
  await expect(actionRow).toHaveCount(0);
  await input.clear();
  await expect(actionRow).toBeVisible();
  await actionRow.click();

  await expect(
    page.locator('[data-slot="inspector-chat-panel"]'),
  ).toBeVisible();
});

test.describe("global create actions", () => {
  let workspace: TestWorkspace | null = null;

  test.beforeEach(async ({ request }) => {
    workspace = await createTestWorkspace(request, "search-actions");
  });

  test.afterEach(async ({ page, request }, testInfo) => {
    if (workspace === null) {
      return;
    }
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
    workspace = null;
  });

  test("upload-document opens with a matter selector outside a matter", async ({
    page,
    request,
  }) => {
    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    await expect
      .poll(
        async () =>
          await apiStatus(page.request, `/workspaces/${testWorkspace.id}`),
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS },
      )
      .toBe(200);

    const input = await openSearch(page);
    const action = page.locator(
      '[data-search-empty-row][data-command-action-id="upload-document"]',
    );
    await expect(action).toBeVisible();
    await expect(input).toHaveValue("");
    await action.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const matterPicker = dialog.getByRole("combobox");
    await expect(matterPicker).toBeVisible();
    await matterPicker.click();
    const matterOption = page.getByRole("option", {
      name: testWorkspace.name,
    });
    await expect(matterOption).toBeVisible();
    await matterOption.click();
    await expect(
      dialog.getByText("Upload files", { exact: true }),
    ).toBeVisible();
  });

  test("new-task is absent outside a matter", async ({ page }) => {
    const input = await openSearch(page);
    await expect(
      page.locator(
        '[data-search-empty-row][data-command-action-id="new-task"]',
      ),
    ).toHaveCount(0);
    await expect(input).toHaveValue("");
  });

  test(
    "matter actions create a task and keep upload scoped to the current matter",
    { tag: CORE_WORKFLOW.searchTask },
    async ({ page, request }) => {
      const testWorkspace = workspace;
      if (testWorkspace === null) {
        throw new Error("Test workspace was not created");
      }
      const { cookies } = await request.storageState();
      await page.context().addCookies(cookies);
      await page.goto(
        `/workspaces/${testWorkspace.id}/${testWorkspace.viewId}`,
        {
          waitUntil: "domcontentloaded",
        },
      );
      await expect(page.locator('[data-slot="sidebar"]')).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });

      const input = await openSearch(page, `/workspaces/${testWorkspace.id}`);
      const taskAction = page.locator(
        '[data-search-empty-row][data-command-action-id="new-task"]',
      );
      await expect(taskAction).toBeVisible();
      await expect(input).toHaveValue("");
      const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
      const entityId = await createdTaskId(
        page,
        testWorkspace.id,
        async () => await taskAction.click(),
      );
      const name = `Review ${testWorkspace.name}`;
      const pane = page.locator('[data-slot="inspector-dock-pane"]');
      const taskName = pane.getByPlaceholder("Untitled task");
      await expect(taskName).toBeVisible(ready);
      await taskName.fill(name);
      const updated = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/tasks/${testWorkspace.id}`,
        ready,
      );
      await taskName.press("Enter");
      const title = pane.locator('[data-slot="inspector-title"]');
      await expect(title).toHaveText(name, ready);
      const close = pane.getByRole("button", { name: "Close", exact: true });
      await close.click();
      await expect(title).toBeHidden(ready);
      expect((await updated).ok()).toBe(true);
      await expect
        .poll(async () => {
          const saved = await apiGet<
            ApiOk<"v1/tasks/:workspaceId/:taskId", "get">
          >(request, `/tasks/${testWorkspace.id}/${entityId}`);
          return saved.name;
        }, ready)
        .toBe(name);

      await page.reload({ waitUntil: "commit" });
      const upcoming = page.locator("section").filter({
        has: page.getByRole("heading", {
          name: "Upcoming agenda",
          exact: true,
        }),
      });
      // The row's accessible name can also include the assignee.
      await upcoming
        .getByRole("button")
        .filter({ has: page.getByText(name, { exact: true }) })
        .click(ready);
      await expect(title).toHaveText(name, ready);
      await close.click();
      await expect(title).toBeHidden(ready);

      await expectOnlyTask(request, {
        workspaceId: testWorkspace.id,
        entityId,
        name,
      });
      const uploadInput = await openSearch(
        page,
        `/workspaces/${testWorkspace.id}`,
      );
      const uploadAction = page.locator(
        '[data-search-empty-row][data-command-action-id="upload-document"]',
      );
      await expect(uploadAction).toBeVisible();
      await expect(uploadInput).toHaveValue("");
      await uploadAction.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("combobox")).toHaveCount(0);
      await expect(dialog.getByText(testWorkspace.name)).toBeVisible();
    },
  );

  const openDeliveryUpload = async (page: Page, request: APIRequestContext) => {
    if (workspace === null) {
      return panic("Test workspace was not created");
    }
    const { id } = workspace;
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    await openSearch(page, `/workspaces/${id}`);
    await page
      .locator(
        '[data-search-empty-row][data-command-action-id="upload-document"]',
      )
      .click();
    const dialog = page.getByRole("dialog", { name: "Upload document" });
    return { dialog, matter: workspace };
  };

  const expectDeliveryFiles = async (
    request: APIRequestContext,
    { id, filePropertyId }: TestWorkspace,
    files: ReadonlyMap<string, Buffer>,
  ) => {
    const readUploadedFiles = async () => {
      const tree = await apiPost<
        ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
      >(request, `/entities/${id}/filesystem-tree`, {});
      return tree.items.flatMap(({ fields, parentId, entityId }) =>
        fields.flatMap(({ content }) =>
          content.type === "file" && files.has(content.fileName)
            ? [{ parentId, entityId, name: content.fileName }]
            : [],
        ),
      );
    };
    await expect
      .poll(
        async () =>
          (await readUploadedFiles()).map(({ name }) => name).toSorted(),
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
      )
      .toEqual([...files.keys()].toSorted());
    const saved = await readUploadedFiles();
    expect(new Set(saved.map(({ parentId }) => parentId)).size).toBe(1);
    for (const { parentId, entityId, name } of saved) {
      expect(parentId).not.toBeNull();
      const entity = await readEntity(request, id, entityId);
      const field =
        findFileFieldForProperty(entity, filePropertyId) ??
        panic("Missing stored delivery file");
      const bytes = await apiDownloadFileField(request, id, field.id);
      expect(bytes).toEqual(files.get(name));
    }
  };

  test("court portal files and details can be downloaded from one matter folder", async ({
    page,
    request,
  }) => {
    const { dialog, matter } = await openDeliveryUpload(page, request);
    await dialog
      .getByRole("button", { name: "Portal Informacyjny Sądów" })
      .click();
    const details = "Identyfikator: WR/D/0000000001\nSygnatura: I ACa 1/26";
    const input = dialog.getByRole("textbox");
    await input.fill(`${details}\n${details}`);
    const upload = dialog.getByRole("button", {
      name: "Choose files and upload",
    });
    await expect(upload).toHaveCount(0);
    await input.fill(details);
    await expect(
      dialog.getByText("I ACa 1-26 · WR-D-0000000001"),
    ).toBeVisible();
    const chooser = page.waitForEvent("filechooser");
    await upload.click();
    const original = "Załącznik testowy";
    await (
      await chooser
    ).setFiles({
      name: "attachment.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(original),
    });
    const files = new Map([
      ["PI I ACa 1-26 · WR-D-0000000001.txt", Buffer.from(details)],
      ["attachment.txt", Buffer.from(original)],
    ]);
    await expectDeliveryFiles(request, matter, files);
  });

  test("e-Doręczenia keeps the export and its contents in one matter folder", async ({
    page,
    request,
  }) => {
    const { dialog, matter } = await openDeliveryUpload(page, request);
    const message = "PPSA-E-11111111-2222-4333-8444-555555555555.pdf";
    const pdf = await readFile(
      new URL(
        "../../src/routes/dev/-components/page-crop.pdf",
        import.meta.url,
      ),
    );
    const attachment = Buffer.from("Załącznik do wiadomości");
    const zip = new ZipArchive();
    zip.set(message, pdf);
    zip.set("pliki/test.txt", attachment);
    const archive = Buffer.from(await zip.generate({ compression: "store" }));
    const choose = dialog.getByRole("button", { name: "e-Doręczenia · ZIP" });
    const upload = dialog.getByRole("button", {
      name: "Upload files · e-Doręczenia",
    });
    for (const buffer of [Buffer.from("invalid"), archive]) {
      const chooser = page.waitForEvent("filechooser");
      await choose.click();
      await (
        await chooser
      ).setFiles({ name: "export.zip", mimeType: "application/zip", buffer });
      if (buffer !== archive) {
        await expect(dialog.getByRole("alert")).toBeVisible();
        await expect(upload).toHaveCount(0);
      }
    }
    await expect(dialog.getByText(message)).toBeVisible();
    await upload.click();
    await expectDeliveryFiles(
      request,
      matter,
      new Map([
        ["export.zip", archive],
        [message, pdf],
        ["test.txt", attachment],
      ]),
    );
  });

  test("fixed matter upload recovers when its name is missing from navigation", async ({
    page,
    request,
  }) => {
    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    // Only requests made after the Retry click list the matter: a background
    // refresh that listed it would remove the button before the click.
    let watchesClicks = false;
    let listed = false;
    await page.route("**/v1/workspaces/navigation**", async (route) => {
      // Asked only until the click: a later request can arrive while the page
      // closes, when it no longer answers.
      if (watchesClicks && !listed) {
        listed = await page.evaluate(
          () => document.documentElement.dataset["retryClicked"] === "true",
        );
      }
      const response = await route.fetch();
      const body: ApiOk<"v1/workspaces/navigation", "get"> =
        await response.json();
      await respond(
        route,
        apiJson(
          "v1/workspaces/navigation",
          "get",
          listed ? body : { ...body, workspaces: [] },
        ),
        { response },
      );
    });
    await openSearch(page, `/workspaces/${testWorkspace.id}`);
    await page
      .locator(
        '[data-search-empty-row][data-command-action-id="upload-document"]',
      )
      .click();
    const dialog = page.getByRole("dialog", { name: "Upload document" });
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Upload files", exact: true }),
    ).toHaveCount(0);
    await page.evaluate(() => {
      document.addEventListener(
        "click",
        () => {
          document.documentElement.dataset["retryClicked"] = "true";
        },
        { capture: true, once: true },
      );
    });
    watchesClicks = true;
    await retry.click();
    await expect(dialog.getByText(testWorkspace.name)).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Upload files", exact: true }),
    ).toBeEnabled();
  });
});
