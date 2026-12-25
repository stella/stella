import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { BoundedSet } from "@/lib/bounded-set";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const SERVER_PREVIEW_ERROR_THRESHOLD = 500;
const toastedPreviewFailures = new BoundedSet<string>(100);

type ExternalReferencePreviewOptions = {
  url: string;
  errorTitle: string;
};

export const externalReferencePreviewOptions = ({
  url,
  errorTitle,
}: ExternalReferencePreviewOptions) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["external-preview", url, errorTitle],
      queryFn: async ({ signal }) =>
        await invokeAppOnlyWrite("external-preview.read", async () => {
          const response = await api["external-preview"].post(
            { url },
            { fetch: { signal } },
          );
          if (response.error) {
            const error = toAPIError(response.error);
            const toastKey = `${url}|${error.status}`;
            if (
              error.status >= SERVER_PREVIEW_ERROR_THRESHOLD &&
              !toastedPreviewFailures.has(toastKey)
            ) {
              toastedPreviewFailures.add(toastKey);
              notifyUserError(error, errorTitle, {
                description: error.message,
              });
            }
          }
          return unwrapApiResponse(response);
        }),
      retry: false,
      staleTime: 1000 * 60 * 10,
    }),
    // A page outside stella: no write of ours changes it.
    { type: "independent" },
  );
