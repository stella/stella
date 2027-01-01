import { QueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { describe, expect, spyOn, test } from "bun:test";

import { stellaToast } from "@stll/ui/toast";

import {
  MEMBER_SESSION,
  memberSessionFor,
} from "@/lib/account/auth-session.test-fixtures";
import { sessionOptions } from "@/lib/auth-query-options";
import { APIError } from "@/lib/errors/api";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  captureDeleteAttempt,
  type DeleteEntitiesVars,
  offerDeleteUndo,
} from "@/lib/workspaces/mutations/entities.logic";
import { workspacesKeys } from "@/lib/workspaces/queries.logic";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";
import { taskKeys } from "@/lib/workspaces/queries/tasks.logic";

const WORKSPACE = "00000000-0000-4000-8000-0000000000a1";
const OTHER_WORKSPACE = "00000000-0000-4000-8000-0000000000a2";
const ENTITY = "00000000-0000-4000-8000-0000000000e1";
const OTHER_ENTITY = "00000000-0000-4000-8000-0000000000e2";

const seed = (queryClient: QueryClient, keys: readonly QueryKey[]) => {
  for (const queryKey of keys) {
    queryClient.setQueryData(queryKey, { seeded: true });
  }
};

const isInvalidated = (queryClient: QueryClient, queryKey: QueryKey) =>
  queryClient.getQueryState(queryKey)?.isInvalidated;

// Keys spanning many entities, including aggregates no collection list names.
const collectionKeys = [
  entitiesKeys.window({ workspaceId: WORKSPACE, filters: [], sorts: [] }),
  entitiesKeys.folders(WORKSPACE),
  entitiesKeys.files(WORKSPACE),
  entitiesKeys.summariesCount(WORKSPACE),
  workspacesKeys.activityAll(WORKSPACE),
];

describe("deleted entity cache invalidation", () => {
  test("marks the entity, every collection, task and overview queries stale", async () => {
    const queryClient = new QueryClient();
    const entityDetailKey = entitiesKeys.detail(WORKSPACE, ENTITY);
    const entityVersionsKey = entitiesKeys.versions(WORKSPACE, ENTITY);
    const untouchedEntityKey = entitiesKeys.detail(WORKSPACE, OTHER_ENTITY);
    const taskDetailKey = taskKeys.detail(WORKSPACE, ENTITY);
    const overviewKey = workspacesKeys.overview(WORKSPACE);
    const otherWorkspaceKey = entitiesKeys.detail(OTHER_WORKSPACE, ENTITY);
    seed(queryClient, [
      entityDetailKey,
      entityVersionsKey,
      untouchedEntityKey,
      ...collectionKeys,
      taskDetailKey,
      overviewKey,
      otherWorkspaceKey,
    ]);

    await resourceMutation({
      mutation: "deleteEntities",
      queryClient,
      mutationFn: async (_variables: { workspaceId: string }) => ({
        changedEntities: { type: "named" as const, entityIds: [ENTITY] },
      }),
    })({ workspaceId: WORKSPACE });

    expect(isInvalidated(queryClient, entityDetailKey)).toBe(true);
    expect(isInvalidated(queryClient, entityVersionsKey)).toBe(true);
    expect(isInvalidated(queryClient, untouchedEntityKey)).toBe(false);
    for (const key of collectionKeys) {
      expect({ key, invalidated: isInvalidated(queryClient, key) }).toEqual({
        key,
        invalidated: true,
      });
    }
    expect(isInvalidated(queryClient, taskDetailKey)).toBe(true);
    expect(isInvalidated(queryClient, overviewKey)).toBe(true);
    expect(isInvalidated(queryClient, otherWorkspaceKey)).toBe(false);
  });
});

test("a retry keeps the confirmed selection and cannot cross a session change", () => {
  const client = new QueryClient();
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const selection = {
    workspaceId: WORKSPACE,
    entityIds: [ENTITY, OTHER_ENTITY],
    name: null,
  };
  const attempt = captureDeleteAttempt(client, selection);
  selection.entityIds.length = 0;
  selection.workspaceId = OTHER_WORKSPACE;
  const submitted: DeleteEntitiesVars[] = [];
  const submit = (request: DeleteEntitiesVars) => {
    submitted.push(request);
  };
  for (const status of [403, 404, 409]) {
    expect(
      attempt.retryAction(new APIError({ status, message: "Refused" }), submit),
    ).toBeUndefined();
  }
  const retry = attempt.retryAction(
    new APIError({ status: 503, message: "Unavailable" }),
    submit,
  );
  retry?.();
  expect(submitted).toEqual([
    { workspaceId: WORKSPACE, entityIds: [ENTITY, OTHER_ENTITY], name: null },
  ]);
  client.setQueryData(
    sessionOptions.queryKey,
    memberSessionFor({ userId: "other", locale: "en" }),
  );
  retry?.();
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  retry?.();
  expect(submitted).toHaveLength(1);
  client.clear();
});

test("only closing an uncancelled delete toast submits, once, for the original session", () => {
  const client = new QueryClient();
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const add = spyOn(stellaToast, "add").mockReturnValue("delete");
  const submitted: string[][] = [];
  const finishes: (() => void)[] = [];
  const request = () => {
    offerDeleteUndo(
      client,
      { workspaceId: WORKSPACE, entityIds: [ENTITY, OTHER_ENTITY], name: null },
      ({ entityIds, finish }) => {
        finishes.push(finish);
        submitted.push(entityIds);
      },
    );
    const toast = add.mock.calls.at(-1)?.[0];
    if (!toast?.action?.onClick || !toast.onClose) {
      throw new TypeError("Expected Undo before deletion");
    }
    expect(toast.timeout).toBeGreaterThan(0);
    return { undo: toast.action.onClick, close: toast.onClose };
  };
  try {
    const cancelled = request();
    expect(submitted).toEqual([]);
    offerDeleteUndo(
      client,
      { workspaceId: WORKSPACE, entityIds: [ENTITY], name: "One" },
      ({ entityIds, finish }) => {
        finishes.push(finish);
        submitted.push(entityIds);
      },
    );
    expect(add.mock.calls.at(-1)?.[0].action).toBeUndefined();
    Reflect.apply(cancelled.undo, undefined, []);
    cancelled.close();
    expect(submitted).toEqual([]);
    const confirmed = request();
    expect(submitted).toEqual([]);
    confirmed.close();
    confirmed.close();
    expect(submitted).toEqual([[ENTITY, OTHER_ENTITY]]);
    for (const finish of finishes) {
      finish();
    }
    const waiting = request();
    const inFlight = captureDeleteAttempt(client, {
      workspaceId: WORKSPACE,
      entityIds: [ENTITY],
      name: null,
    });
    const session = client
      .getQueryCache()
      .find({ queryKey: sessionOptions.queryKey, exact: true });
    session?.setState({
      status: "error",
      error: new TypeError("Session unavailable"),
    });
    waiting.close();
    expect(submitted).toHaveLength(1);
    expect(add.mock.calls.at(-1)?.[0].type).toBe("error");
    expect(inFlight.isCurrent()).toBe(true);
    client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const stale = request();
    client.setQueryData(
      sessionOptions.queryKey,
      memberSessionFor({ userId: "different", locale: "en" }),
    );
    stale.close();
    expect(inFlight.isCurrent()).toBe(false);
    expect(submitted).toHaveLength(1);
  } finally {
    add.mockRestore();
    client.clear();
  }
});
