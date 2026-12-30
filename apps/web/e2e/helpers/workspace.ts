import {
  type APIRequestContext,
  expect,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { panic, Result } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";

import { apiDeleteStatus, apiGet, apiPut } from "./api";

type FileProperty = { id: string };

export type TestWorkspace = {
  id: string;
  /** `<label>-<nonce>`, unique per created matter. */
  name: string;
  filePropertyId: string;
  viewId: string;
};

type WorkspaceReadProperty = {
  id: string;
  content: { type: string };
};

type ViewListItem = { id: string };

type TestWorkspaceOperations = {
  /** Creates the matter and returns the id the server minted for it. */
  create: (workspace: { name: string }) => Promise<string>;
  delete: (workspaceId: string) => Promise<void>;
  properties: (workspaceId: string) => Promise<WorkspaceReadProperty[]>;
  views: (workspaceId: string) => Promise<ViewListItem[]>;
};

const isFileProperty = (
  p: WorkspaceReadProperty,
): p is FileProperty & WorkspaceReadProperty => p.content.type === "file";

export const createTestWorkspace = async (
  request: APIRequestContext,
  label = "e2e",
  { memberUserIds }: { memberUserIds?: string[] } = {},
): Promise<TestWorkspace> =>
  await createTestWorkspaceWithOperations(
    {
      create: async ({ name }) =>
        (
          await apiPut<{ id: string }>(request, "/workspaces", {
            name,
            memberUserIds,
          })
        ).id,
      delete: async (workspaceId) => {
        await deleteTestWorkspace(request, workspaceId);
      },
      properties: async (workspaceId) =>
        await apiGet<WorkspaceReadProperty[]>(
          request,
          `/properties/${workspaceId}`,
        ),
      views: async (workspaceId) =>
        await apiGet<ViewListItem[]>(request, `/views/${workspaceId}`),
    },
    label,
  );

export const createTestWorkspaceWithOperations = async (
  operations: TestWorkspaceOperations,
  label = "e2e",
): Promise<TestWorkspace> => {
  const name = `${label}-${randomUUID().slice(0, 8)}`;
  const workspaceId = await operations.create({ name });

  const initialized = await Result.tryPromise(async () => {
    // Find the file property and first view, both auto-created with the workspace.
    const properties = await operations.properties(workspaceId);
    const fileProperty = properties.find(isFileProperty);
    if (!fileProperty) {
      panic(
        `workspace ${workspaceId} has no file property: ${JSON.stringify(properties)}`,
      );
    }

    const views = await operations.views(workspaceId);
    const firstView = views.at(0);
    if (!firstView) {
      panic(`workspace ${workspaceId} has no views`);
    }

    return {
      id: workspaceId,
      name,
      filePropertyId: fileProperty.id,
      viewId: firstView.id,
    };
  });

  if (Result.isOk(initialized)) {
    return initialized.value;
  }

  const cleanup = await Result.tryPromise(async () => {
    await operations.delete(workspaceId);
  });
  if (Result.isError(cleanup)) {
    throw new AggregateError(
      [initialized.error.cause, cleanup.error.cause],
      `workspace ${workspaceId} setup and rollback both failed`,
    );
  }

  throw initialized.error.cause;
};

type DeleteTestWorkspaceOptions = {
  /** A page still open on the workspace. After a passing test it leaves
   * first, so refetches it starts during teardown cannot read storage the
   * deletion removes. After a failure it stays, so the failure screenshot
   * Playwright takes after the hooks still shows the failing state. */
  leave?: { page: Page; testInfo: TestInfo };
};

const unsavedTextRefusalSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    code: v.literal("unsaved_text_would_end" satisfies ApiRefusalCode),
    endingText: v.object({ confirmation: v.string() }),
  }),
);

/** Deletes a matter a test made, with whatever text the test left in it. */
export const deleteTestWorkspace = async (
  request: APIRequestContext,
  workspaceId: string,
  { leave }: DeleteTestWorkspaceOptions = {},
): Promise<void> => {
  if (
    leave !== undefined &&
    leave.testInfo.status === leave.testInfo.expectedStatus &&
    !leave.page.isClosed()
  ) {
    await leave.page.goto("about:blank", { waitUntil: "commit" });
  }
  const path = `/workspaces/${workspaceId}`;
  const outcome: { failure: Error | null } = { failure: null };
  let confirmedUnsavedText: string | undefined;
  await expect
    .poll(
      async () => {
        const attempt = await Result.tryPromise(
          async () =>
            await apiDeleteStatus(
              request,
              path,
              confirmedUnsavedText === undefined
                ? undefined
                : { confirmedUnsavedText },
            ),
        );
        // expect.poll retries thrown errors too; return before surfacing failures.
        if (Result.isError(attempt)) {
          outcome.failure = attempt.error;
          return true;
        }
        const result = attempt.value;
        if (
          result.status === 404 ||
          (result.status >= 200 && result.status < 300)
        ) {
          return true;
        }
        if (
          result.status === 409 &&
          result.body.includes(
            "Wait for document processing or another deletion attempt to finish",
          )
        ) {
          return false;
        }
        const unsavedText = v.safeParse(unsavedTextRefusalSchema, result.body);
        if (result.status === 409 && unsavedText.success) {
          confirmedUnsavedText = unsavedText.output.endingText.confirmation;
          return false;
        }
        outcome.failure = new Error(
          `DELETE ${path} -> ${String(result.status)}: ${result.body}`,
        );
        return true;
      },
      { timeout: 30_000, intervals: [250, 500, 1000, 2000] },
    )
    .toBe(true);
  if (outcome.failure !== null) {
    throw outcome.failure;
  }
};
