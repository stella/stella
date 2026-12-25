import type { Page, WebSocketRoute } from "@playwright/test";
import { panic } from "better-result";

import { e2eEnv } from "./env";
import { expect } from "./test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "./wait-budgets";

export const readDocumentText = async (page: Page) =>
  (await page.locator(".layout-run-text").allTextContents()).join("");

/** The editor says that everything typed has reached the room. */
export const syncedStatus = (page: Page) =>
  page.getByRole("status").filter({ hasText: "Synced" }).first();

export const roomOrigin = e2eEnv.collaborationOrigin;

/** Cuts one page off its room and lets it back in. */
export const controlRoomTransport = async (page: Page) => {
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

export const expectCollaborativeDocumentReady = async ({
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

export const openCollaborativeDocument = async ({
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
