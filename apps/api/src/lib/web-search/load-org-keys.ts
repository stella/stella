import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  organizationSettings,
  organizationToolCredentials,
} from "@/api/db/schema";
import type { OrgSettingsReader } from "@/api/lib/ai-config-loader";
import type { SafeId } from "@/api/lib/branded-types";
import {
  decryptContent,
  toolCredentialCipher,
} from "@/api/lib/content-encryption";
import { getDisabledNativeToolSlugsFromSettingsRow } from "@/api/lib/mcp-connectors/catalog-metadata";
import type {
  ResolvedWebSearchProviders,
  WebSearchDeployConfig,
  WebSearchKeys,
} from "@/api/lib/web-search/select-provider";
import {
  resolveWebSearchProviders,
  webSearchDeployConfigFromEnv,
} from "@/api/lib/web-search/select-provider";
import { selectedWebServices } from "@/api/lib/web-search/tool-services/choices";

const decryptOptional = async (
  organizationId: SafeId<"organization">,
  ciphertext: Buffer | null | undefined,
  iv: Buffer | null | undefined,
) => {
  if (!ciphertext && !iv) {
    return Result.ok(null);
  }
  if (!ciphertext || !iv) {
    return Result.err("incomplete");
  }
  return await Result.tryPromise(
    async () => await decryptContent(organizationId, ciphertext, iv),
  );
};

const webColumns = {
  practiceJurisdictions: organizationSettings.practiceJurisdictions,
  nativeToolOverrides: organizationSettings.nativeToolOverrides,
  searchService: organizationSettings.searchService,
  readService: organizationSettings.readService,
  webSearchApiKeyEncrypted: organizationSettings.webSearchApiKeyEncrypted,
  webSearchApiKeyIv: organizationSettings.webSearchApiKeyIv,
  urlFetchApiKeyEncrypted: organizationSettings.urlFetchApiKeyEncrypted,
  urlFetchApiKeyIv: organizationSettings.urlFetchApiKeyIv,
  exaSupplier: organizationToolCredentials.supplier,
  exaCiphertext: organizationToolCredentials.ciphertext,
  exaIv: organizationToolCredentials.iv,
  exaRegion: organizationToolCredentials.region,
};
const exaJoin = and(
  eq(
    organizationToolCredentials.organizationId,
    organizationSettings.organizationId,
  ),
  eq(organizationToolCredentials.supplier, "exa"),
);
export const loadToolServiceRow = async (
  db: OrgSettingsReader,
  organizationId: SafeId<"organization">,
) => {
  const [row] = await db
    .select({
      ...webColumns,
      translateService: organizationSettings.translateService,
      deeplApiKeyEncrypted: organizationSettings.deeplApiKeyEncrypted,
      deeplApiKeyIv: organizationSettings.deeplApiKeyIv,
    })
    .from(organizationSettings)
    .leftJoin(organizationToolCredentials, exaJoin)
    .where(eq(organizationSettings.organizationId, organizationId))
    .limit(1);
  return row;
};
/** One tenant-scoped snapshot of the choices, credentials and native tool policy. */
export const loadOrgWebSearchRow = async (
  db: OrgSettingsReader,
  organizationId: SafeId<"organization">,
) => {
  const [row] = await db
    .select(webColumns)
    .from(organizationSettings)
    .leftJoin(organizationToolCredentials, exaJoin)
    .where(eq(organizationSettings.organizationId, organizationId))
    .limit(1);
  return row;
};

export type OrgWebSearchKeyRow = NonNullable<
  Awaited<ReturnType<typeof loadOrgWebSearchRow>>
>;
// Decrypt only eligible suppliers. A damaged key makes its job unavailable
// even if the deployment has a shared key or the supplier accepts no key.
const resolveWebSearchKeysFromRow = async (
  organizationId: SafeId<"organization">,
  row: OrgWebSearchKeyRow | null | undefined,
  deploy: WebSearchDeployConfig,
): Promise<WebSearchKeys> => {
  const selected = selectedWebServices(deploy, row ?? undefined);
  const keys: WebSearchKeys = { searchApiKey: null, fetchApiKey: null };
  if (!row) {
    return keys;
  }
  if (row.searchService !== null || row.readService !== null) {
    keys.choices = {
      searchService: row.searchService,
      readService: row.readService,
    };
  }
  if (selected.search === "tavily") {
    const result = await decryptOptional(
      organizationId,
      row.webSearchApiKeyEncrypted,
      row.webSearchApiKeyIv,
    );
    if (result.isErr()) {
      keys.searchUnreadable = true;
    } else {
      keys.searchApiKey = result.value;
    }
  }
  if (selected.read === "jina") {
    const result = await decryptOptional(
      organizationId,
      row.urlFetchApiKeyEncrypted,
      row.urlFetchApiKeyIv,
    );
    if (result.isErr()) {
      keys.readUnreadable = true;
    } else {
      keys.fetchApiKey = result.value;
    }
  }
  const { exaSupplier, exaCiphertext, exaIv, exaRegion } = row;
  if (
    (selected.search === "exa" || selected.read === "exa") &&
    exaSupplier === "exa" &&
    exaCiphertext &&
    exaIv &&
    (exaRegion === "eu" || exaRegion === "standard")
  ) {
    const result = await Result.tryPromise(
      async () =>
        await toolCredentialCipher(
          organizationId,
          exaSupplier,
          exaRegion,
        ).decrypt(exaCiphertext, exaIv),
    );
    if (result.isErr()) {
      if (selected.search === "exa") {
        keys.searchUnreadable = true;
      }
      if (selected.read === "exa") {
        keys.readUnreadable = true;
      }
    } else {
      keys.exa = { apiKey: result.value, region: exaRegion };
    }
  }
  return keys;
};

/** Catalogue installation is independent of the current toggle. */
export const hasWebSearchCapability = async (
  organizationId: SafeId<"organization">,
  row: OrgWebSearchKeyRow | null | undefined,
  deploy = webSearchDeployConfigFromEnv(),
) => {
  const keys = await resolveWebSearchKeysFromRow(organizationId, row, deploy);
  return resolveWebSearchProviders(deploy, keys).webSearchProvider !== null;
};

export const loadWebSearchKeys = async (
  db: OrgSettingsReader,
  organizationId: SafeId<"organization">,
  deploy: WebSearchDeployConfig,
): Promise<WebSearchKeys> =>
  await resolveWebSearchKeysFromRow(
    organizationId,
    await loadOrgWebSearchRow(db, organizationId),
    deploy,
  );

export const resolveWebSearchProvidersFromOrgSettingsRow = async (
  organizationId: SafeId<"organization">,
  row: OrgWebSearchKeyRow | null | undefined,
  deploy = webSearchDeployConfigFromEnv(),
): Promise<ResolvedWebSearchProviders> => {
  if (
    getDisabledNativeToolSlugsFromSettingsRow(row ?? undefined).includes(
      "web-search",
    )
  ) {
    return { webSearchProvider: null, urlFetcher: null };
  }
  return resolveWebSearchProviders(
    deploy,
    await resolveWebSearchKeysFromRow(organizationId, row, deploy),
  );
};

export const loadWebSearchProvidersForOrg = async (
  db: OrgSettingsReader,
  organizationId: SafeId<"organization">,
  deploy = webSearchDeployConfigFromEnv(),
): Promise<ResolvedWebSearchProviders> =>
  await resolveWebSearchProvidersFromOrgSettingsRow(
    organizationId,
    await loadOrgWebSearchRow(db, organizationId),
    deploy,
  );

export const resolveWebSearchProvidersResultFromOrgSettingsRow = async (
  organizationId: SafeId<"organization">,
  row: OrgWebSearchKeyRow | null | undefined,
  deploy = webSearchDeployConfigFromEnv(),
): Promise<Result<ResolvedWebSearchProviders, unknown>> => {
  const keys = await resolveWebSearchKeysFromRow(organizationId, row, deploy);
  if (keys.searchUnreadable) {
    return Result.err("key-unreadable");
  }
  return Result.ok(resolveWebSearchProviders(deploy, keys));
};

export const webResearchMode = ({
  webSearchProvider,
  urlFetcher,
}: ResolvedWebSearchProviders) => {
  if (!webSearchProvider) {
    return "none";
  }
  return urlFetcher ? "search_and_fetch" : "search";
};

export const loadWebResearchMode = async (
  db: OrgSettingsReader,
  organizationId: SafeId<"organization">,
) => webResearchMode(await loadWebSearchProvidersForOrg(db, organizationId));
