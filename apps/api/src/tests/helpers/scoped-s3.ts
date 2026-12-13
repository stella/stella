import { S3Client } from "@aws-sdk/client-s3";

import {
  setScopedS3ClientFactoryForTesting,
  setScopedSigningEnabledForTesting,
} from "@/api/lib/s3-presign";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";

/**
 * A store that grants nothing to the process's own credentials. Only a
 * session opened for an organization or workspace is served, only under that
 * prefix, and, having no right to list, it is refused a key the store does
 * not hold.
 */
export const startScopedOnlyS3 = (): FakeS3 & {
  /** Requests signed with the process's own credentials. */
  readonly ownerRequests: () => FakeS3["requests"];
} => {
  const prefixes = new Map<string, string>();
  const store = startFakeS3({
    isRefused: ({ accessKeyId, exists, key, method }) => {
      const prefix =
        accessKeyId === null ? undefined : prefixes.get(accessKeyId);
      return (
        prefix === undefined ||
        !key.startsWith(prefix) ||
        (!exists && method !== "PUT")
      );
    },
  });
  setScopedSigningEnabledForTesting(() => true);
  setScopedS3ClientFactoryForTesting(
    async ({ organizationId, workspaceId }) => {
      const accessKeyId = `SCOPED${prefixes.size}`;
      prefixes.set(
        accessKeyId,
        workspaceId
          ? `${organizationId}/${workspaceId}/`
          : `${organizationId}/`,
      );
      return await Promise.resolve({
        client: new S3Client({
          credentials: { accessKeyId, secretAccessKey: "scoped-secret" },
          endpoint: store.endpoint,
          forcePathStyle: true,
          region: "eu-central-1",
        }),
        expiresAt: Number.POSITIVE_INFINITY,
      });
    },
  );
  return {
    ...store,
    ownerRequests: () =>
      store.requests.filter(
        ({ accessKeyId }) => accessKeyId === null || !prefixes.has(accessKeyId),
      ),
  };
};
