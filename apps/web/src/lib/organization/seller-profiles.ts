import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import {
  DOCUMENT_UPLOAD_PUT_TIMEOUT_MS,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import type { SellerLogoUploadMimeType } from "@stll/api-contract/seller-logo";
import { fetchWithTimeout } from "@stll/fetch";
import type { SettlementAccountCoordinates } from "@stll/invoicing";
import { sha256Hex } from "@stll/sha256/browser";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { withActiveUpload } from "@/lib/files/active-uploads";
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

export type SellerProfilePatch = Parameters<
  ReturnType<(typeof api)["seller-profiles"]>["patch"]
>[0];

export type SellerProfileCommand =
  | { type: "create"; values: SellerProfileInput }
  | { type: "update"; id: string; values: SellerProfilePatch }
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
      return unwrapApiResponse(await profile.patch(command.values));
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
}: Extract<SellerLogoCommand, { type: "upload" }>) =>
  await withActiveUpload(async () => {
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
  });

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

const listSettlementAccounts = async (
  sellerProfileId: string,
  cursor: string | undefined,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api["seller-profiles"]({
      sellerProfileId: toSafeId<"sellerProfile">(sellerProfileId),
    }).accounts.get({
      query: { ...(cursor === undefined ? {} : { cursor }) },
      fetch: { signal },
    }),
  );

export const settlementAccountsOptions = ({
  organizationId,
  sellerProfileId,
}: {
  organizationId: string;
  sellerProfileId: string;
}) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...sellerProfilesKeys.all(organizationId),
        "accounts",
        sellerProfileId,
      ],
      initialPageParam: stringCursorSeed(),
      queryFn: async ({ pageParam, signal }) =>
        listSettlementAccounts(sellerProfileId, pageParam, signal),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [
        RESOURCE_TYPE.SETTLEMENT_ACCOUNT,
        RESOURCE_TYPE.SELLER_PROFILE,
      ],
      scope: { type: "organization", organizationId },
    },
  );

export type SettlementAccount = Awaited<
  ReturnType<typeof listSettlementAccounts>
>["items"][number];

export const settlementAccountCoordinatesOf = (
  account: SettlementAccount,
): SettlementAccountCoordinates => {
  switch (account.scheme) {
    case "iban":
      return {
        scheme: "iban",
        iban: account.iban ?? "",
        bic: account.bic,
        accountNumber: account.accountNumber,
      };
    case "uk_domestic":
      return {
        scheme: "uk_domestic",
        sortCode: account.sortCode ?? "",
        accountNumber: account.accountNumber ?? "",
        bic: account.bic,
      };
    case "us_domestic":
      return {
        scheme: "us_domestic",
        routingNumber: account.routingNumber ?? "",
        accountNumber: account.accountNumber ?? "",
        accountType: account.accountType ?? "checking",
        bic: account.bic,
      };
    default:
      account.scheme satisfies never;
      return panic("Unknown settlement account scheme");
  }
};

export type SettlementAccountCreateInput = Parameters<
  ReturnType<(typeof api)["seller-profiles"]>["accounts"]["post"]
>[0];

export type SettlementAccountPatch = Parameters<
  ReturnType<ReturnType<(typeof api)["seller-profiles"]>["accounts"]>["patch"]
>[0];

export type SettlementAccountCommand =
  | {
      type: "create";
      sellerProfileId: string;
      values: SettlementAccountCreateInput;
    }
  | {
      type: "update";
      sellerProfileId: string;
      id: string;
      values: SettlementAccountPatch;
    }
  | { type: "default"; sellerProfileId: string; id: string }
  | { type: "archive"; sellerProfileId: string; id: string };

export const sendSettlementAccountCommand = async (
  command: SettlementAccountCommand,
  idempotentRequest: IdempotentRequest,
) => {
  const sellerProfileId = toSafeId<"sellerProfile">(command.sellerProfileId);
  if (command.type === "create") {
    return invokeCapability(
      "seller-profiles.accounts.create",
      async (request) =>
        unwrapApiResponse(
          await api["seller-profiles"]({ sellerProfileId }).accounts.post(
            command.values,
            {
              ...request,
              headers: {
                "Idempotency-Key": idempotentRequest.headers["Idempotency-Key"],
                ...request.headers,
              },
            },
          ),
        ),
    );
  }
  const settlementAccountId = toSafeId<"settlementAccount">(command.id);
  const account = api["seller-profiles"]({ sellerProfileId }).accounts({
    settlementAccountId,
  });
  switch (command.type) {
    case "update":
      return invokeCapability(
        "seller-profiles.accounts.update",
        async (request) =>
          unwrapApiResponse(await account.patch(command.values, request)),
      );
    case "default":
      return invokeCapability(
        "seller-profiles.accounts.default.update",
        async (request) =>
          unwrapApiResponse(await account.default.post(undefined, request)),
      );
    case "archive":
      return invokeCapability(
        "seller-profiles.accounts.archive",
        async (request) =>
          unwrapApiResponse(await account.archive.post(undefined, request)),
      );
    default:
      command satisfies never;
      return panic("Unexpected settlement account command");
  }
};
