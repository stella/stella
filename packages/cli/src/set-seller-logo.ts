import { Result } from "better-result";

import type { CliActionAdmissionRefusal } from "./action-admission-refusal.js";
import type {
  CapabilityInvocation,
  LocalFile,
  UploadFailure,
} from "./upload-document.js";
import {
  invocationFailure,
  invokeCapabilityTool,
  parseUploadReservation,
  putPresignedObject,
  readBoundedLocalFile,
} from "./upload-document.js";

/**
 * The capabilities `stella seller-profile set-logo` runs, in order: open a
 * presigned upload, then store the uploaded file as the logo. Both are
 * writes; the server scans the file and redraws it for print.
 */
export const SELLER_LOGO_CAPABILITIES = {
  reserve: "seller-profiles.logo.uploads.create",
  store: "seller-profiles.logo.update",
} as const;

type SellerLogoCapability =
  (typeof SELLER_LOGO_CAPABILITIES)[keyof typeof SELLER_LOGO_CAPABILITIES];

export type SetSellerLogoDependencies = {
  invoke: (
    capability: SellerLogoCapability,
    input: Record<string, unknown>,
  ) => Promise<CapabilityInvocation>;
  put: (request: {
    bytes: Uint8Array;
    headers: Readonly<Record<string, string>>;
    url: string;
  }) => Promise<Result<void, string | CliActionAdmissionRefusal>>;
  readLocalFile: (filePath: string) => Promise<Result<LocalFile, string>>;
};

export const createSetSellerLogoDependencies = ({
  serverUrl,
  token,
}: {
  serverUrl: string;
  token: string;
}): SetSellerLogoDependencies => ({
  invoke: async (capability, input) =>
    await invokeCapabilityTool({
      serverUrl,
      token,
      access: "write",
      capability,
      input,
      confirm: undefined,
    }),
  put: putPresignedObject,
  readLocalFile: readBoundedLocalFile,
});

export type SetSellerLogoInput = {
  filePath: string;
  sellerProfileId: string;
};

/**
 * Upload a local image and store it as an issuer profile's logo. A store
 * that fails after the PUT reports the upload id, which stays storable until
 * its URL expires; an upload that never stored is discarded by the server.
 */
export const setSellerLogo = async ({
  dependencies,
  input: { filePath, sellerProfileId },
}: {
  dependencies: SetSellerLogoDependencies;
  input: SetSellerLogoInput;
}): Promise<Result<unknown, UploadFailure>> => {
  const localFile = await dependencies.readLocalFile(filePath);
  if (Result.isError(localFile)) {
    return Result.err({ type: "local", message: localFile.error });
  }
  const { bytes, mimeType, sha256Hex } = localFile.value;
  const params = { sellerProfileId };
  const reserved = await dependencies.invoke(SELLER_LOGO_CAPABILITIES.reserve, {
    params,
    body: { mimeType, size: bytes.byteLength, sha256Hex },
  });
  if (reserved.status !== "ok") {
    return Result.err(invocationFailure(reserved));
  }
  const reservation = parseUploadReservation(reserved.payload);
  if (reservation === null) {
    return Result.err({
      type: "server-response",
      message: `${SELLER_LOGO_CAPABILITIES.reserve} returned an unexpected response`,
    });
  }
  const put = await dependencies.put({
    bytes,
    headers: reservation.headers,
    url: reservation.url,
  });
  if (Result.isError(put)) {
    return Result.err({
      type: "put",
      message: typeof put.error === "string" ? put.error : put.error.message,
      ...(typeof put.error === "string" ? {} : { admission: put.error }),
      cleanupWarning: undefined,
    });
  }
  const stored = await dependencies.invoke(SELLER_LOGO_CAPABILITIES.store, {
    params,
    body: { uploadId: reservation.uploadId, mimeType },
  });
  if (stored.status !== "ok") {
    return Result.err({
      type: "finalize",
      failure: invocationFailure(stored),
      uploadId: reservation.uploadId,
    });
  }
  return Result.ok(stored.payload);
};
