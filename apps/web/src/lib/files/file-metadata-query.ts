import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import {
  type FileMetadataQueryKey,
  fileMetadataQueryKey,
} from "@/lib/files/file-metadata-query.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type FileMetadataOptions = FileMetadataQueryKey & { enabled?: boolean };

type FileMetadata = {
  fileId: string;
  fileName: string;
  mimeType: string;
  originalMimeType: string;
};

export const fileMetadataOptions = (props: FileMetadataOptions) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: fileMetadataQueryKey(props),
      enabled: props.enabled ?? true,
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) => {
        const response = await api
          .files({ workspaceId: props.workspaceId })
          .url({ fieldId: props.fieldId })
          .get({
            query: { purpose: props.purpose ?? "display" },
            fetch: { signal },
          });

        const data = unwrapApiResponse(response);
        // Without a `part` the endpoint answers with the file itself.
        if (data.kind !== "file") {
          return panic("The file link answered with a part");
        }

        return {
          fileId: data.fileId,
          fileName: data.fileName,
          mimeType: data.mimeType,
          originalMimeType: data.originalMimeType,
        } satisfies FileMetadata;
      },
    }),
    {
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.USER_FILE,
      ],
      scope: { type: "workspace", workspaceId: props.workspaceId },
    },
  );
