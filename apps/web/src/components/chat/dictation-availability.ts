import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { Result } from "better-result";

import { captureSessionQueryOwner } from "@/lib/account/auth-query-owner";
import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const availability = (owner: { organizationId: string; userId: string }) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["dictation-available", owner.organizationId, owner.userId],
      staleTime: STALE_TIME.FIVE.MINUTES,
      retry: false,
      queryFn: async ({ signal }) => {
        const result = await api.dictation.models.get({ fetch: { signal } });
        if (result.error?.status === 403) {
          return false;
        }
        return unwrapApiResponse(result).defaultModelId !== null;
      },
    }),
    { type: "independent" },
  );

export const warmDictation = async (client: QueryClient) => {
  const owner = captureSessionQueryOwner(client);
  if (owner?.organizationId) {
    const options = availability({
      organizationId: owner.organizationId,
      userId: owner.userId,
    });
    // A failed check must leave recording available.
    await Result.tryPromise(async () => client.query(options));
  }
};

// Only a known refusal prevents capture. A missing or failed read never delays a press.
export const dictationUnavailable = (client: QueryClient) => {
  const owner = captureSessionQueryOwner(client);
  if (!owner?.organizationId) {
    return false;
  }
  const options = availability({
    organizationId: owner.organizationId,
    userId: owner.userId,
  });
  const cached = client.getQueryState(options.queryKey);
  return cached?.status === "success" && cached.data === false;
};
