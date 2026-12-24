/**
 * Compile-time contract of `apiWrite`; never executed. Each `@ts-expect-error`
 * is itself an error when the call it covers starts to compile.
 */
import type { APIRequestContext } from "@playwright/test";

import { apiWrite } from "../helpers/api";

export const apiWriteContract = async (request: APIRequestContext) => {
  const params = { workspaceId: "0197a3f2-0000-7000-8000-000000000000" };
  const path = "v1/tasks/:workspaceId";
  const saved = await apiWrite(request, {
    method: "put",
    path,
    params,
    body: { name: "Review the agreement" },
  });
  saved.entityId satisfies string;

  await apiWrite(request, {
    method: "put",
    path,
    params,
    // @ts-expect-error a field the route does not take
    body: { name: "Review the agreement", title: "Agreement" },
  });
  await apiWrite(request, {
    method: "put",
    path,
    params,
    // @ts-expect-error the route requires a name
    body: {},
  });
  await apiWrite(request, {
    method: "put",
    path,
    // @ts-expect-error the parameter is named workspaceId
    params: { matterId: params.workspaceId },
    body: { name: "Review the agreement" },
  });
  await apiWrite(request, {
    method: "put",
    path: "v1/tasks/:unknownId",
    params: { unknownId: params.workspaceId },
    // @ts-expect-error no such route
    body: { name: "Review the agreement" },
  });
};
