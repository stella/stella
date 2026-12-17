import { Result } from "better-result";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { declaredMimeMatchesMagic } from "@/api/lib/file-scan/magic";

const PROFILE_PHOTO_MAX_BYTES = 32 * 1024;
const PROFILE_PHOTO_TIMEOUT_MS = 1500;

type ProfilePhotoOptions = {
  accessToken: string;
  permit: ThirdPartyOutboundPermit;
  fetchBytes?: typeof safeOutboundFetchBytes;
};

export const readProfilePhoto = async ({
  accessToken,
  permit,
  fetchBytes = safeOutboundFetchBytes,
}: ProfilePhotoOptions) => {
  const response = await fetchBytes({
    url: new URL("https://graph.microsoft.com/v1.0/me/photos/48x48/$value"),
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "image/jpeg, image/png",
    },
    transfer: {
      type: "bounded-metadata",
      totalTimeoutMs: PROFILE_PHOTO_TIMEOUT_MS,
    },
    permit,
  });
  if (Result.isError(response)) {
    return { type: "unavailable", reason: "transport" } as const;
  }
  const { status, body } = response.value;
  if (status === 404) {
    return { type: "absent" } as const;
  }
  const bytes = new Uint8Array(body);
  const mime = ["image/jpeg", "image/png"].find((type) =>
    declaredMimeMatchesMagic(type, bytes),
  );
  if (
    status !== 200 ||
    bytes.byteLength > PROFILE_PHOTO_MAX_BYTES ||
    mime === undefined
  ) {
    return { type: "unavailable", reason: "response" } as const;
  }
  return {
    type: "photo",
    image: `data:${mime};base64,${Buffer.from(body).toString("base64")}`,
  } as const;
};
