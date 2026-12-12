import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import {
  DOCUMENT_UPLOAD_PUT_TIMEOUT_MS,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import type { SellerLogoUploadMimeType } from "@stll/api-contract/seller-logo";
import { fetchWithTimeout } from "@stll/fetch";
import { sha256Hex } from "@stll/sha256/browser";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { stringCursorSeed } from "@/lib/infinite-query";
import { sellerProfilesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const sellerProfilesKeys = {
  all: sellerProfilesQueryRoot,
};

const listSellerProfiles = async (
  cursor: string | undefined,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api["seller-profiles"].get({
      query: { ...(cursor === undefined ? {} : { cursor }) },
      fetch: { signal },
    }),
  );

export const sellerProfilesOptions = (organizationId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: sellerProfilesKeys.all(organizationId),
      initialPageParam: stringCursorSeed(),
      queryFn: async ({ pageParam, signal }) =>
        listSellerProfiles(pageParam, signal),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.SELLER_PROFILE],
      scope: { type: "organization", organizationId },
    },
  );

export const sellerProfileOptions = ({
  organizationId,
  id,
}: {
  organizationId: string;
  id: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [...sellerProfilesKeys.all(organizationId), "profile", id],
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["seller-profiles"]({
            sellerProfileId: toSafeId<"sellerProfile">(id),
          }).get({ fetch: { signal } }),
        ),
    }),
    {
      resources: [RESOURCE_TYPE.SELLER_PROFILE],
      scope: { type: "organization", organizationId },
    },
  );

export type SellerProfile = Awaited<
  ReturnType<typeof listSellerProfiles>
>["items"][number];
export type SellerProfileInput = Parameters<
  (typeof api)["seller-profiles"]["post"]
>[0];

export type SellerProfileCommand =
  | { type: "create"; values: SellerProfileInput }
  | { type: "update"; id: string; values: SellerProfileInput }
  | { type: "default"; id: string }
  | { type: "archive"; id: string };

export const sendSellerProfileCommand = async (
  command: SellerProfileCommand,
  request: IdempotentRequest,
) => {
  if (command.type === "create") {
    return unwrapApiResponse(
      await api["seller-profiles"].post(command.values, request),
    );
  }
  const profile = api["seller-profiles"]({
    sellerProfileId: toSafeId<"sellerProfile">(command.id),
  });
  switch (command.type) {
    case "update":
      return unwrapApiResponse(
        await profile.patch({
          ...command.values,
          registrationId: command.values.registrationId ?? null,
          taxId: command.values.taxId ?? null,
          vatId: command.values.vatId ?? null,
          registerEntry: command.values.registerEntry ?? null,
          barRegistration: command.values.barRegistration ?? null,
          addressLine1: command.values.addressLine1 ?? null,
          addressLine2: command.values.addressLine2 ?? null,
          city: command.values.city ?? null,
          postalCode: command.values.postalCode ?? null,
          country: command.values.country ?? null,
          email: command.values.email ?? null,
          iban: command.values.iban ?? null,
          bic: command.values.bic ?? null,
          accountNumber: command.values.accountNumber ?? null,
          footerNotes: command.values.footerNotes ?? null,
        }),
      );
    case "default":
      return unwrapApiResponse(await profile.default.post());
    case "archive":
      return unwrapApiResponse(await profile.archive.post());
    default:
      command satisfies never;
      return panic("Unexpected seller profile command");
  }
};

export type SellerLogoCommand =
  | {
      type: "upload";
      id: string;
      file: File;
      mimeType: SellerLogoUploadMimeType;
    }
  | { type: "remove"; id: string };

/**
 * Opens an upload slot, PUTs the file to it, then stores it as the profile's
 * logo. A rejected PUT is not checked here: storing then refuses with
 * `seller_logo_upload_unavailable`, the server being the one authority on
 * whether the upload arrived. The server scans and checks the file again; the
 * caller's type and size check only spares a doomed upload.
 */
const uploadSellerLogo = async ({
  id,
  file,
  mimeType,
}: Extract<SellerLogoCommand, { type: "upload" }>) => {
  const logo = api["seller-profiles"]({
    sellerProfileId: toSafeId<"sellerProfile">(id),
  }).logo;
  const body = {
    mimeType,
    size: file.size,
    sha256Hex: await sha256Hex(file),
  };
  const upload = await invokeCapability(
    "seller-profiles.logo.uploads.create",
    async (request) =>
      unwrapApiResponse(await logo.uploads.post(body, request)),
  );
  await fetchWithTimeout(upload.url, {
    method: "PUT",
    headers: upload.headers,
    body: file,
    // The response body is never read: storing reports a failed upload.
    timeout: { type: "headers", ms: DOCUMENT_UPLOAD_PUT_TIMEOUT_MS },
  });
  return invokeCapability("seller-profiles.logo.update", async (request) =>
    unwrapApiResponse(
      await logo.put({ uploadId: upload.uploadId, mimeType }, request),
    ),
  );
};

export const sendSellerLogoCommand = async (command: SellerLogoCommand) => {
  switch (command.type) {
    case "upload":
      return await uploadSellerLogo(command);
    case "remove":
      return invokeCapability("seller-profiles.logo.delete", async (request) =>
        unwrapApiResponse(
          await api["seller-profiles"]({
            sellerProfileId: toSafeId<"sellerProfile">(command.id),
          }).logo.delete(undefined, request),
        ),
      );
    default:
      command satisfies never;
      return panic("Unexpected seller logo command");
  }
};
