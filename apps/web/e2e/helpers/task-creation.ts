import { type APIRequestContext, expect, type Page } from "@playwright/test";
import * as v from "valibot";

import { safeIdSchema } from "@stll/api-contract/safe-id";

import { apiGet } from "./api";
import type { ApiOk } from "./route-mock";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

export const createdTaskId = async (
  page: Page,
  workspaceId: string,
  trigger: () => Promise<void> | void,
) => {
  const [created] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname.replace(/\/$/u, "") ===
          `/v1/tasks/${workspaceId}`,
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    ),
    trigger(),
  ]);
  expect(created.ok()).toBe(true);
  return v.parse(v.object({ entityId: safeIdSchema }), await created.json())
    .entityId;
};

// In a fresh matter, include tasks hidden by agenda filters or pagination.
export const expectOnlyTask = async (
  request: APIRequestContext,
  {
    workspaceId,
    entityId,
    name,
  }: { workspaceId: string; entityId: string; name: string },
) => {
  const stored = await apiGet<ApiOk<"v1/tasks", "get">>(
    request,
    `/tasks?matterId=${workspaceId}&assignee=any&openOnly=false`,
  );
  expect(stored.nextCursor).toBeNull();
  expect(
    stored.items.map(({ id, matterId, name: storedName }) => ({
      id,
      matterId,
      name: storedName,
    })),
  ).toEqual([{ id: entityId, matterId: workspaceId, name }]);
};
