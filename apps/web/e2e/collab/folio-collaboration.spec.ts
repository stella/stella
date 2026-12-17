import type {
  BrowserContext,
  Page,
  WebSocket,
  WebSocketRoute,
} from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDeleteStatus,
  apiDownloadFileField,
  apiGet,
  apiPut,
  apiStatus,
  apiUploadDocx,
} from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { readOrganizationSession, test } from "../helpers/member-test";
import { apiError, respond } from "../helpers/route-mock";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const WEB_BASE_URL = process.env["E2E_WEB_URL"] ?? "http://localhost:3000";
const publicationReceipt = v.object({
  status: v.literal("published"),
  idempotent: v.boolean(),
  versionId: v.string(),
  versionNumber: v.number(),
});

const readDocumentText = async (page: Page) =>
  (await page.locator(".layout-run-text").allTextContents()).join("");

const syncedStatus = (page: Page) =>
  page.getByRole("status").filter({ hasText: "Synced" }).first();

const roomOrigin = new URL(
  process.env["VITE_COLLAB_URL"] ?? "ws://localhost:3002",
).origin;

const controlRoomTransport = async (page: Page) => {
  const resume = Promise.withResolvers<undefined>();
  let paused = false;
  let current: { client: WebSocketRoute; server: WebSocketRoute } | undefined;
  await page.routeWebSocket(
    (url) => url.origin === roomOrigin,
    async (client) => {
      if (paused) {
        await resume.promise;
      }
      current = { client, server: client.connectToServer() };
    },
  );
  return {
    disconnect: async () => {
      const live =
        current ?? panic("The editor did not open a collaboration socket");
      paused = true;
      await Promise.all([
        live.client.close({ code: 1012 }),
        live.server.close({ code: 4000 }),
      ]);
    },
    reconnect: () => resume.resolve(undefined),
  };
};

const expectCollaborativeDocumentReady = async ({
  expectedText,
  page,
}: {
  expectedText: string;
  page: Page;
}) => {
  // Publication is enabled only after the editor has joined and synced.
  await expect(
    page.getByRole("button", { exact: true, name: "Create version" }).first(),
  ).toBeEnabled({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS });
  await expect(syncedStatus(page)).toBeVisible();
  await expect
    .poll(async () => await readDocumentText(page), {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    })
    .toContain(expectedText);
};

const openCollaborativeDocument = async ({
  entityId,
  expectedText,
  fieldId,
  page,
  viewId,
  workspaceId,
}: {
  entityId: string;
  expectedText: string;
  fieldId: string;
  page: Page;
  viewId: string;
  workspaceId: string;
}) => {
  await page.goto(
    `/workspaces/${workspaceId}/${viewId}/document` +
      `?entity=${entityId}&field=${fieldId}&editing=true`,
    { timeout: 90_000, waitUntil: "commit" },
  );
  await expectCollaborativeDocumentReady({ expectedText, page });
};

test.describe("lockless DOCX collaboration", () => {
  let collaboratorContext: BrowserContext | null = null;
  let workspace: TestWorkspace | null = null;

  test.afterEach(async ({ page, request }, testInfo) => {
    await collaboratorContext?.close();
    collaboratorContext = null;
    if (workspace !== null) {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
      workspace = null;
    }
  });

  test("two organization members converge across rejoin and a second publication", async ({
    browser,
    browserErrors,
    member,
    page,
    request,
  }) => {
    workspace = await createTestWorkspace(request, "folio-collaboration", {
      memberUserIds: [member.userId],
    });
    const testWorkspace = workspace;
    const docxBuffer = await readFile(DOCX_PATH);
    const uploaded = await apiUploadDocx(
      request,
      testWorkspace.id,
      testWorkspace.filePropertyId,
      {
        name: "stella-collaboration-e2e.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: docxBuffer,
      },
    );
    const currentFile = async () =>
      findFileFieldForProperty(
        await readEntity(request, testWorkspace.id, uploaded.entityId),
        testWorkspace.filePropertyId,
      ) ?? panic("DOCX file field missing");
    const publishedText = async (fieldId: string) =>
      plainDocumentText(
        await readDocumentXml(
          await apiDownloadFileField(request, testWorkspace.id, fieldId),
        ),
      );
    const fileField = await currentFile();
    const originalFieldFile = await apiGet<{ entityVersionId: string }>(
      request,
      `/entities/${testWorkspace.id}/entity/${uploaded.entityId}/field/${fileField.id}/file`,
    );

    collaboratorContext = await newWatchedContext(browser, {
      baseURL: WEB_BASE_URL,
      storageState: await member.api.storageState(),
    });
    expect(
      (await readOrganizationSession(collaboratorContext.request)).user.id,
    ).toBe(member.userId);
    const collaboratorPage = await collaboratorContext.newPage();
    const ownerSockets: WebSocket[] = [];
    page.on("websocket", (socket) => {
      if (new URL(socket.url()).origin === roomOrigin) {
        ownerSockets.push(socket);
      }
    });
    let stopTrackingCollaborator = browserErrors.trackPage(collaboratorPage);

    try {
      await openCollaborativeDocument({
        entityId: uploaded.entityId,
        expectedText: "Stella E2E test document.",
        fieldId: fileField.id,
        page,
        viewId: testWorkspace.viewId,
        workspaceId: testWorkspace.id,
      });
      await openCollaborativeDocument({
        entityId: uploaded.entityId,
        expectedText: "Stella E2E test document.",
        fieldId: fileField.id,
        page: collaboratorPage,
        viewId: testWorkspace.viewId,
        workspaceId: testWorkspace.id,
      });

      const firstParagraph = page.locator(".layout-run-text", {
        hasText: "Stella E2E",
      });
      const collaboratorParagraph = collaboratorPage.locator(
        ".layout-run-text",
        { hasText: "Stella E2E" },
      );
      await firstParagraph.click();
      await collaboratorParagraph.click();
      await expect(page.locator("[data-peer]")).toHaveCount(1);

      const firstToken = ` FIRST_EDIT`;
      await page.keyboard.type(firstToken);
      await expect
        .poll(async () => await readDocumentText(collaboratorPage))
        .toContain(firstToken);

      await firstParagraph.click();
      await collaboratorParagraph.click();
      const firstConcurrentToken = ` LEFT_EDIT`;
      const secondConcurrentToken = ` RIGHT_EDIT`;
      await Promise.all([
        page.keyboard.insertText(firstConcurrentToken),
        collaboratorPage.keyboard.insertText(secondConcurrentToken),
      ]);
      await expect
        .poll(async () => {
          const [left, right] = await Promise.all([
            readDocumentText(page),
            readDocumentText(collaboratorPage),
          ]);
          return {
            converged: left === right,
            leftEdit: left.includes(firstConcurrentToken),
            rightEdit: left.includes(secondConcurrentToken),
          };
        })
        .toEqual({ converged: true, leftEdit: true, rightEdit: true });

      const beforePublication = await readDocumentText(page);
      const createVersion = page
        .getByRole("button", { exact: true, name: "Create version" })
        .first();
      const publish = async () => {
        const [response] = await Promise.all([
          page.waitForResponse(
            (candidate) =>
              candidate.request().method() === "POST" &&
              candidate.url().endsWith("/folio-collab-rooms/publish-version"),
            { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS },
          ),
          createVersion.click(),
        ]);
        return response;
      };
      const whilePublishingToken = ` OPEN_EDIT`;
      await collaboratorParagraph.click();
      await collaboratorPage.keyboard.press("Control+End");
      const [publishResponse] = await Promise.all([
        publish(),
        collaboratorPage.keyboard.insertText(whilePublishingToken),
      ]);
      expect(publishResponse.ok()).toBe(true);
      await expect(page.getByText("Version created").first()).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
      });

      await expect
        .poll(async () => await readDocumentText(page))
        .toContain(whilePublishingToken);
      await expect(
        page
          .getByRole("button", { exact: true, name: "Create version" })
          .first(),
      ).toBeEnabled();
      await expect(
        collaboratorPage
          .getByRole("button", { exact: true, name: "Create version" })
          .first(),
      ).toBeEnabled();

      const deletion = await apiDeleteStatus(
        request,
        `/entities/${testWorkspace.id}/entity/${uploaded.entityId}/versions/${originalFieldFile.entityVersionId}`,
      );
      expect(deletion.status).toBe(409);

      const matter = `/workspaces/${testWorkspace.id}`;
      const entity = `/entities/${testWorkspace.id}/entity/${uploaded.entityId}`;
      const ownerToken = "OWNER_EDIT";
      await test.step("the server rechecks membership while both editors stay open", async () => {
        await expectCollaborativeDocumentReady({
          page: collaboratorPage,
          expectedText: whilePublishingToken,
        });
        const ownerSocket =
          ownerSockets.at(-1) ?? panic("Owner did not join the room");
        expect(ownerSocket.isClosed()).toBe(false);
        const beforeRevocation = await readDocumentText(page);
        expect(await readDocumentText(collaboratorPage)).toBe(beforeRevocation);
        expect(await apiStatus(member.api, entity)).toBe(200);
        // The matter event stream normally navigates away on its own 404.
        // Delay only its reconnect so the room socket has to enforce access.
        const closed = Promise.withResolvers<undefined>();
        collaboratorPage.once("close", () => closed.resolve(undefined));
        await collaboratorPage.route(
          (url) => url.pathname.endsWith(`${matter}/events`),
          async () => await closed.promise,
        );
        const [denial, removed] = await Promise.all([
          collaboratorPage.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              response.url().endsWith("/folio-collab-rooms/join"),
            { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS },
          ),
          apiDeleteStatus(request, `${matter}/members/${member.userId}`),
        ]);
        expect(removed.status).toBe(200);
        expect([403, 404]).toContain(denial.status());
        if (denial.status() === 403) {
          browserErrors.expectCaptured(
            /Failed to load resource:.*403.*\/folio-collab-rooms\/join/u,
          );
        }
        if (EXPECTS_DEV_RUNTIME) {
          browserErrors.expectCaptured(
            /We could not find what you requested|You do not have permission to do this/u,
          );
        }
        await expect(
          collaboratorPage
            .getByRole("status")
            .filter({ hasText: "View only" })
            .first(),
        ).toBeVisible();
        await expect(
          collaboratorPage
            .getByRole("button", { exact: true, name: "Create version" })
            .first(),
        ).toBeDisabled();
        await collaboratorPage.locator(".layout-run-text").first().click();
        await collaboratorPage.keyboard.press("Control+End");
        await collaboratorPage.keyboard.insertText("REVOKED_EDIT");
        expect(await apiStatus(member.api, matter)).toBe(404);
        expect(await apiStatus(member.api, entity)).toBe(404);
        expect(await apiStatus(request, entity)).toBe(200);
        await expectCollaborativeDocumentReady({
          page,
          expectedText: whilePublishingToken,
        });
        expect(await readDocumentText(collaboratorPage)).toBe(beforeRevocation);
        expect(await readDocumentText(page)).toBe(beforeRevocation);
        await page.locator(".layout-run-text").first().click();
        await page.keyboard.press("Control+End");
        await page.keyboard.insertText(ownerToken);
        await expectCollaborativeDocumentReady({
          page,
          expectedText: ownerToken,
        });
        expect(ownerSocket.isClosed()).toBe(false);
        expect(await readDocumentText(collaboratorPage)).toBe(beforeRevocation);
      });
      stopTrackingCollaborator();
      await collaboratorContext.close();
      collaboratorContext = null;
      await test.step("restore membership before reopening the document", async () => {
        await apiPut(request, `${matter}/members`, { userId: member.userId });
        expect(await apiStatus(member.api, entity)).toBe(200);
      });
      await page.reload({ timeout: 90_000, waitUntil: "commit" });
      await expectCollaborativeDocumentReady({
        expectedText: ownerToken,
        page,
      });
      const publishedFileField = await currentFile();
      expect(publishedFileField.id).not.toBe(fileField.id);
      const firstPublication = await publishedText(publishedFileField.id);
      // The concurrent edit may race the snapshot, but must survive rejoin.
      expect(firstPublication.replace(whilePublishingToken, "")).toBe(
        beforePublication,
      );
      collaboratorContext = await newWatchedContext(browser, {
        baseURL: WEB_BASE_URL,
        storageState: await member.api.storageState(),
      });
      expect(
        (await readOrganizationSession(collaboratorContext.request)).user.id,
      ).toBe(member.userId);
      const rejoinedPage = await collaboratorContext.newPage();
      stopTrackingCollaborator = browserErrors.trackPage(rejoinedPage);
      const transport = await controlRoomTransport(rejoinedPage);
      await openCollaborativeDocument({
        entityId: uploaded.entityId,
        expectedText: ownerToken,
        fieldId: publishedFileField.id,
        page: rejoinedPage,
        viewId: testWorkspace.viewId,
        workspaceId: testWorkspace.id,
      });

      const beforeDisconnect = await readDocumentText(page);
      expect(await readDocumentText(rejoinedPage)).toBe(beforeDisconnect);
      expect(
        beforeDisconnect
          .replace(ownerToken, "")
          .replace(whilePublishingToken, ""),
      ).toBe(beforePublication);
      const secondToken = "RECOVERED_EDIT";
      const onlineToken = "CONNECTED_EDIT";
      await test.step("isolate one editor while both keep typing", async () => {
        try {
          await transport.disconnect();
          await expect(
            rejoinedPage
              .getByRole("status")
              .filter({ hasText: "Reconnecting" })
              .first(),
          ).toBeVisible();
          await expect(
            rejoinedPage
              .getByRole("button", { exact: true, name: "Create version" })
              .first(),
          ).toBeDisabled();
          await rejoinedPage.locator(".layout-run-text").first().click();
          await rejoinedPage.keyboard.press("Control+End");
          await rejoinedPage.keyboard.insertText(secondToken);
          await page.locator(".layout-run-text").first().click();
          await page.keyboard.press("Control+Home");
          await page.keyboard.insertText(onlineToken);
          await expect
            .poll(async () => await readDocumentText(rejoinedPage))
            .toContain(secondToken);
          await expect
            .poll(async () => await readDocumentText(page))
            .toContain(onlineToken);
          expect(await readDocumentText(page)).not.toContain(secondToken);
          expect(await readDocumentText(rejoinedPage)).not.toContain(
            onlineToken,
          );
        } finally {
          transport.reconnect();
        }
      });
      await test.step("reconnect and converge without reloading either editor", async () => {
        await expectCollaborativeDocumentReady({
          page: rejoinedPage,
          expectedText: onlineToken,
        });
        await expectCollaborativeDocumentReady({
          page,
          expectedText: secondToken,
        });
        await expect
          .poll(async () => {
            const [left, right] = await Promise.all([
              readDocumentText(page),
              readDocumentText(rejoinedPage),
            ]);
            return (
              left === right &&
              left.split(onlineToken).length === 2 &&
              left.split(secondToken).length === 2
            );
          })
          .toBe(true);
      });

      const convergedText = await readDocumentText(page);
      const versionHistory = async () => {
        const history = await apiGet<{
          versions: { id: string }[];
          olderCursor: string | null;
        }>(request, `${entity}/versions`);
        expect(history.olderCursor).toBeNull();
        return history.versions.map(({ id }) => id);
      };
      const previousVersions = await versionHistory();
      // Lose the first response after a real commit. Only the user's retry
      // should send a second POST, using the original publication identity.
      const committed: v.InferOutput<typeof publicationReceipt>[] = [];
      let attempts = 0;
      await page.route(
        "**/folio-collab-rooms/publish-version",
        async (route) => {
          if (route.request().method() !== "POST") {
            await route.continue();
            return;
          }
          attempts += 1;
          if (attempts > 1) {
            await route.continue();
            return;
          }
          const response = await route.fetch({
            timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
          });
          try {
            expect(response.ok()).toBe(true);
            committed.push(v.parse(publicationReceipt, await response.json()));
            await respond(
              route,
              apiError(503, { message: "Publication response interrupted" }),
              { response },
            );
          } finally {
            await response.dispose();
          }
        },
      );
      browserErrors.expectCaptured(
        /Failed to load resource:.*503.*\/folio-collab-rooms\/publish-version/u,
      );
      if (EXPECTS_DEV_RUNTIME) {
        browserErrors.expectCaptured(/The service is temporarily unavailable/u);
      }
      const interrupted = await publish();
      expect(interrupted.status()).toBe(503);
      await expect(
        page.getByText("Could not create version").first(),
      ).toBeVisible();
      // The commit can replace the editor while the interrupted response
      // re-enables publication. Check all three conditions in one budget.
      const enabledCreateVersion = createVersion.and(
        page.getByRole("button", { disabled: false }),
      );
      await expect
        .poll(async () => ({
          canPublish: await enabledCreateVersion.isVisible(),
          synced: await syncedStatus(page).isVisible(),
          text: await readDocumentText(page),
        }))
        .toEqual({ canPublish: true, synced: true, text: convergedText });
      expect(attempts).toBe(1);
      const replay = await publish();
      expect(replay.ok()).toBe(true);
      const receipt = v.parse(publicationReceipt, await replay.json());
      expect(receipt.idempotent).toBe(true);
      expect(committed).toEqual([{ ...receipt, idempotent: false }]);
      await expect(page.getByText("Version created").first()).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
      });
      expect(attempts).toBe(2);
      expect(await versionHistory()).toEqual([
        receipt.versionId,
        ...previousVersions,
      ]);
      const secondFileField = await currentFile();
      expect(secondFileField.id).not.toBe(publishedFileField.id);
      expect(
        await apiGet(
          request,
          `/entities/${testWorkspace.id}/entity/${uploaded.entityId}/field/${secondFileField.id}/file`,
        ),
      ).toMatchObject({ entityVersionId: receipt.versionId });
      const secondPublication = await publishedText(secondFileField.id);
      expect(secondPublication).toBe(convergedText);
      expect(secondPublication.split(onlineToken)).toHaveLength(2);
      expect(secondPublication.split(secondToken)).toHaveLength(2);
      // A caret can land inside an earlier edit. Undo only the two insertions
      // and require every character of the pre-disconnect document to survive.
      expect(
        secondPublication.replace(secondToken, "").replace(onlineToken, ""),
      ).toBe(beforeDisconnect);
      // The publisher and its peer can render the new version at different times.
      await expect
        .poll(
          async () =>
            Promise.all([
              readDocumentText(page),
              readDocumentText(rejoinedPage),
            ]),
          { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS },
        )
        .toEqual([secondPublication, secondPublication]);
    } finally {
      stopTrackingCollaborator();
    }
  });
});
