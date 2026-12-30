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
  readDocumentVersionIds,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { readOrganizationSession, test } from "../helpers/member-test";
import { closeNotice } from "../helpers/notice";
import { apiError, relay, respond } from "../helpers/route-mock";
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
/** A tight file row gives its room to the name; here the status fits too. */
const ROOMY_VIEWPORT = { height: 1080, width: 1920 };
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
  await expect(syncedStatus(page)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  });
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
  test.use({ viewport: ROOMY_VIEWPORT });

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
      viewport: ROOMY_VIEWPORT,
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
      const matter = `/workspaces/${testWorkspace.id}`;
      const returnToDocument = async (expectedText: string) => {
        await expect(page).toHaveURL(
          ({ pathname }) => !pathname.endsWith("/document"),
          { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS },
        );
        await openCollaborativeDocument({
          entityId: uploaded.entityId,
          expectedText,
          fieldId: (await currentFile()).id,
          page,
          viewId: testWorkspace.viewId,
          workspaceId: testWorkspace.id,
        });
      };
      const clickPublish = async () => {
        const [response] = await Promise.all([
          page.waitForResponse(
            (candidate) =>
              candidate.request().method() === "POST" &&
              (candidate
                .url()
                .endsWith("/folio-collab-rooms/publish-version") ||
                (!candidate.ok() &&
                  candidate.url().endsWith("/folio-collab-rooms/checkpoint"))),
            { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS },
          ),
          page.locator(`a[href="${matter}"]`).click(),
        ]);
        return response;
      };
      const checkpointEcho =
        /^console\.error: \[action-failure\] reported \(http:\/\/localhost:\d+\/@vite\/client\)$/u;
      const echoCount = () =>
        browserErrors.entries().filter((entry) => checkpointEcho.test(entry))
          .length;
      const publish = async (texts: string[], alreadyRetried: boolean) => {
        expect(echoCount()).toBe(alreadyRetried ? 1 : 0);
        const first = await clickPublish();
        if (!first.url().endsWith("/folio-collab-rooms/checkpoint")) {
          return { response: first, retried: false };
        }
        expect(alreadyRetried, "A second checkpoint refusal").toBe(false);
        expect(first.status(), "checkpoint before publication").toBe(409);
        expect(await first.json()).toMatchObject({
          code: "folio_collab_checkpoint_changed",
        });
        browserErrors.expectCaptured(
          /Failed to load resource:.*409.*\/folio-collab-rooms\/checkpoint/u,
        );
        if (EXPECTS_DEV_RUNTIME) {
          browserErrors.expectCaptured(
            /The request conflicts with the current state/u,
          );
        }
        const notice = page.getByText("Could not create version").first();
        await expect(notice).toBeVisible();
        await expect.poll(echoCount).toBe(1);
        browserErrors.expectCaptured(checkpointEcho);
        // The next failure in the interrupted-reply step must show its own notice.
        await closeNotice(page, notice, {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
        });
        await expect(page).toHaveURL(/\/document\?/u);
        await expect
          .poll(
            async () => {
              const current = await readDocumentText(page);
              return {
                synced: await syncedStatus(page).isVisible(),
                missing: texts.filter((text) => !current.includes(text)),
              };
            },
            { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS },
          )
          .toEqual({ synced: true, missing: [] });
        const retry = await clickPublish();
        expect(
          retry.url(),
          "Could not create version on the second attempt",
        ).toMatch(/\/folio-collab-rooms\/publish-version$/u);
        return { response: retry, retried: true };
      };
      const whilePublishingToken = ` OPEN_EDIT`;
      await collaboratorParagraph.click();
      await collaboratorPage.keyboard.press("Control+End");
      const [publication] = await Promise.all([
        publish(
          [firstConcurrentToken, secondConcurrentToken, whilePublishingToken],
          false,
        ),
        collaboratorPage.keyboard.insertText(whilePublishingToken),
      ]);
      expect(publication.response.ok()).toBe(true);
      await returnToDocument(whilePublishingToken);
      await expect(syncedStatus(collaboratorPage)).toBeVisible();

      const deletion = await apiDeleteStatus(
        request,
        `/entities/${testWorkspace.id}/entity/${uploaded.entityId}/versions/${originalFieldFile.entityVersionId}`,
      );
      expect(deletion.status).toBe(409);

      const entity = `/entities/${testWorkspace.id}/entity/${uploaded.entityId}`;
      const ownerToken = "OWNER_EDIT";
      await test.step("the server rechecks membership while both editors stay open", async () => {
        await expectCollaborativeDocumentReady({
          page: collaboratorPage,
          expectedText: whilePublishingToken,
        });
        // The matter event stream also ends access: an event delivered before
        // it closes refetches the document, and its own 404 leaves the matter.
        // Either closes the editor before the room's next membership check, so
        // reopen with that stream pending: only the room can enforce access.
        const closed = Promise.withResolvers<undefined>();
        collaboratorPage.once("close", () => closed.resolve(undefined));
        await collaboratorPage.route(
          (url) => url.pathname.endsWith(`${matter}/events`),
          async () => await closed.promise,
        );
        await openCollaborativeDocument({
          entityId: uploaded.entityId,
          expectedText: whilePublishingToken,
          fieldId: (await currentFile()).id,
          page: collaboratorPage,
          viewId: testWorkspace.viewId,
          workspaceId: testWorkspace.id,
        });
        const ownerSocket =
          ownerSockets.at(-1) ?? panic("Owner did not join the room");
        expect(ownerSocket.isClosed()).toBe(false);
        const beforeRevocation = await readDocumentText(page);
        expect(await readDocumentText(collaboratorPage)).toBe(beforeRevocation);
        expect(await apiStatus(member.api, entity)).toBe(200);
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
        await expect(syncedStatus(collaboratorPage)).toBeHidden();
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
      if (publication.retried) {
        expect(firstPublication).toContain(whilePublishingToken);
      }
      expect(firstPublication.replace(whilePublishingToken, "")).toBe(
        beforePublication,
      );
      collaboratorContext = await newWatchedContext(browser, {
        baseURL: WEB_BASE_URL,
        storageState: await member.api.storageState(),
        viewport: ROOMY_VIEWPORT,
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
          await expect(syncedStatus(rejoinedPage)).toBeHidden();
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
      const previousVersions = await readDocumentVersionIds(request, entity);
      // Lose the first response after a real commit. Only the user's retry
      // should send a second POST, using the original publication identity.
      const receipts: v.InferOutput<typeof publicationReceipt>[] = [];
      let attempts = 0;
      await page.route(
        "**/folio-collab-rooms/publish-version",
        async (route) => {
          if (route.request().method() !== "POST") {
            await route.continue();
            return;
          }
          attempts += 1;
          const isRetry = attempts > 1;
          const response = await route.fetch({
            timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
          });
          try {
            expect(response.ok()).toBe(true);
            // Read here: the page leaves once it has the reply, and the
            // browser then drops the body.
            receipts.push(v.parse(publicationReceipt, await response.json()));
            if (isRetry) {
              await relay(route, response);
              return;
            }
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
      const interrupted = await publish(
        [onlineToken, secondToken],
        publication.retried,
      );
      expect(interrupted.response.status()).toBe(503);
      await expect(
        page.getByText("Could not create version").first(),
      ).toBeVisible();
      // A failed exit keeps the editor open for a retry of the same version.
      await expect(page).toHaveURL(/\/document\?/u);
      await expect
        .poll(async () => ({
          synced: await syncedStatus(page).isVisible(),
          text: await readDocumentText(page),
        }))
        .toEqual({ synced: true, text: convergedText });
      expect(attempts).toBe(1);
      const replay = await clickPublish();
      expect(replay.ok()).toBe(true);
      const receipt = receipts.at(-1) ?? panic("The retry got no receipt");
      expect(receipt.idempotent).toBe(true);
      expect(receipts).toEqual([{ ...receipt, idempotent: false }, receipt]);
      await returnToDocument(convergedText);
      expect(attempts).toBe(2);
      expect(await readDocumentVersionIds(request, entity)).toEqual([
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
      expect(echoCount()).toBe(
        publication.retried || interrupted.retried ? 1 : 0,
      );
    } finally {
      stopTrackingCollaborator();
    }
  });
});
