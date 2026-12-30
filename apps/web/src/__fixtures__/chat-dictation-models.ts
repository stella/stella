import type { WebApiRoutes } from "@/lib/api-contract";

export const chatDictationModels = (
  pathname: string,
  input: RequestInfo | URL,
  init?: RequestInit,
) => {
  const method =
    init?.method ?? (input instanceof Request ? input.method : "GET");
  if (pathname === "/v1/dictation/models" && method === "GET") {
    return Response.json({
      defaultModelId: null,
      models: [],
      unavailable: null,
    } satisfies WebApiRoutes["dictation"]["models"]["get"]["response"][200]);
  }
  return undefined;
};
