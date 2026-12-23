import { Result } from "better-result";

import {
  BUSINESS_REGISTRY_CONFIGURATION,
  BUSINESS_REGISTRY_CREDENTIAL_SLUGS,
  isBusinessRegistryCredentialSlug,
} from "@stll/api-contract";
import type {
  BusinessRegistryCredentialSlug,
  BusinessRegistrySlug,
} from "@stll/api-contract";
import { CompaniesHouseAuthError } from "@stll/business-registries/companies-house";
import { DenueAuthError } from "@stll/business-registries/denue";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import type { SafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import type { RegistryHandler } from "@/api/lib/business-registries/dispatch";
import { decryptContent, encryptContent } from "@/api/lib/content-encryption";
import type { EncryptedContent } from "@/api/lib/content-encryption";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

// Provider secrets must never use content-encryption's local plaintext envelope.
export const encryptRegistryCredential = async (
  organizationId: SafeId<"organization">,
  credential: string,
): Promise<Result<EncryptedContent, HandlerError>> => {
  if (!envDocumentProcessingWorker.CONTENT_ENCRYPTION_KEY) {
    return Result.err(
      new HandlerError({
        status: 503,
        code: "registry_secret_storage_unavailable",
        message: "Secure credential storage is not configured on this server",
      }),
    );
  }
  return await Result.tryPromise({
    try: async () => await encryptContent(organizationId, credential),
    catch: () =>
      new HandlerError({
        status: 500,
        message: "Could not secure registry credentials",
      }),
  });
};

/**
 * The query a new credential is tried with before it is saved. Each one is
 * refused on a bad credential before the register looks the record up, so a
 * record that does not exist still tells a working credential apart: Companies
 * House answers 401 for a bad key and 404 for an unallocated number.
 */
export const REGISTRY_CREDENTIAL_PROBE_QUERIES = {
  "companies-house": "99999999",
  denue: "restaurante",
  edgar: "320193",
} as const satisfies Record<BusinessRegistryCredentialSlug, string>;

export const bindRegistryCredential = (
  handler: RegistryHandler,
  credential: string,
): RegistryHandler => {
  const search = handler.search;
  return {
    ...handler,
    isDeployAvailable: () => handler.isDeployAvailable(credential),
    lookup: async (input, options) =>
      await handler.lookup(input, { ...options, credential }),
    search:
      search === null
        ? null
        : async (input, options) =>
            await search(input, { ...options, credential }),
    mapError: (error) => {
      if (HandlerError.is(error)) {
        return error;
      }
      if (
        error instanceof CompaniesHouseAuthError ||
        error instanceof DenueAuthError
      ) {
        return new HandlerError({
          status: 400,
          code: "registry_credentials_rejected",
          message: "The registry rejected the configured credentials",
        });
      }
      const mapped = handler.mapError(error);
      // Upstream errors can contain credential-bearing URLs (DENUE).
      return new HandlerError({
        status: mapped?.status ?? 502,
        code: "registry_request_failed",
        message: `The ${handler.slug} registry request failed. Check the identifier and configured credentials, or retry later.`,
      });
    },
  };
};

type OrganizationRegistryOptions = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
};

export const loadOrganizationRegistryCredentialRows = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) =>
  await boundedAll({
    invariant:
      "one row per organization and registry (primary key in db/schema/workspace-admin.ts)",
    max: BUSINESS_REGISTRY_CREDENTIAL_SLUGS.length,
    table: "business_registry_credentials",
    query: (limit) =>
      tx.query.businessRegistryCredentials.findMany({
        where: { organizationId: { eq: organizationId } },
        columns: { registry: true, ciphertext: true, iv: true },
        limit,
      }),
  });

export type OrganizationRegistryCredentialRow = Awaited<
  ReturnType<typeof loadOrganizationRegistryCredentialRows>
>[number];

export const buildOrganizationRegistryDispatch = async (
  organizationId: SafeId<"organization">,
  rows: readonly OrganizationRegistryCredentialRow[],
) => {
  const configured = await Promise.all(
    rows.map(async (row) => ({
      registry: row.registry,
      credential: await decryptContent(organizationId, row.ciphertext, row.iv),
      version: hashSha256Hex(row.ciphertext),
    })),
  );
  const overrides = new Map<BusinessRegistrySlug, RegistryHandler>();
  for (const entry of configured) {
    const base =
      overrides.get(entry.registry) ??
      BUSINESS_REGISTRY_DISPATCH[entry.registry];
    overrides.set(entry.registry, {
      ...bindRegistryCredential(base, entry.credential),
      cacheVersion: entry.version,
    });
  }
  return {
    ...BUSINESS_REGISTRY_DISPATCH,
    ...Object.fromEntries(overrides),
  };
};

export const getOrganizationRegistryDispatch = async ({
  scopedDb,
  organizationId,
}: OrganizationRegistryOptions) => {
  const rows = await scopedDb(
    async (tx) =>
      await loadOrganizationRegistryCredentialRows(tx, organizationId),
  );
  return await buildOrganizationRegistryDispatch(organizationId, rows);
};

export const getOrganizationRegistryHandler = async ({
  registry,
  ...context
}: OrganizationRegistryOptions & { registry: BusinessRegistrySlug }) => {
  if (!isBusinessRegistryCredentialSlug(registry)) {
    return BUSINESS_REGISTRY_DISPATCH[registry];
  }
  const dispatch = await getOrganizationRegistryDispatch(context);
  return dispatch[registry];
};

export const getOrganizationRegistryAvailability = async (
  context: OrganizationRegistryOptions,
) => {
  const dispatch = await getOrganizationRegistryDispatch(context);
  return (registry: BusinessRegistrySlug) =>
    dispatch[registry].isDeployAvailable();
};

export const availableRegistryHandlersForOrg = ({
  disabledNativeToolSlugs,
  dispatch,
}: {
  disabledNativeToolSlugs: readonly string[] | undefined;
  dispatch: Record<BusinessRegistrySlug, RegistryHandler>;
}): readonly RegistryHandler[] =>
  Object.values(dispatch).filter(
    (handler) =>
      !(disabledNativeToolSlugs?.includes(handler.nativeToolSlug) ?? false) &&
      handler.isDeployAvailable(),
  );

export const registryConfigurationStatus = (
  registry: BusinessRegistrySlug,
  organizationConfigured: boolean,
) => {
  const configuration = BUSINESS_REGISTRY_CONFIGURATION[registry];
  if (configuration === "none") {
    return {
      registry,
      configuration,
      status: "ready",
      source: "public",
    } as const;
  }
  if (organizationConfigured) {
    return {
      registry,
      configuration,
      status: "ready",
      source: "organization",
    } as const;
  }
  if (BUSINESS_REGISTRY_DISPATCH[registry].isDeployAvailable()) {
    return {
      registry,
      configuration,
      status: "ready",
      source: "deployment",
    } as const;
  }
  return {
    registry,
    configuration,
    status: "configuration-required",
    source: null,
  } as const;
};
