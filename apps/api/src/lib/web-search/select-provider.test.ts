import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { maskWebSearchKey } from "@/api/lib/web-search/keys";
import {
  hasWebSearchCapability,
  resolveWebSearchProvidersFromOrgSettingsRow,
  webResearchMode,
} from "@/api/lib/web-search/load-org-keys";
import type { WebSearchDeployConfig } from "@/api/lib/web-search/select-provider";
import { resolveWebSearchProviders } from "@/api/lib/web-search/select-provider";
import { toolServiceSettings } from "@/api/lib/web-search/tool-services/settings";

const deploy = (
  overrides: Partial<WebSearchDeployConfig> = {},
): WebSearchDeployConfig => ({
  featureEnabled: true,
  searchProvider: "tavily",
  fetchProvider: "jina",
  platformSearchApiKey: undefined,
  platformFetchApiKey: undefined,
  ...overrides,
});

describe("resolveWebSearchProviders", () => {
  test("feature flag off disables both providers even with keys", () => {
    const resolved = resolveWebSearchProviders(
      deploy({ featureEnabled: false, platformSearchApiKey: "platform" }),
      { searchApiKey: "org" },
    );
    expect(resolved.webSearchProvider).toBeNull();
    expect(resolved.urlFetcher).toBeNull();
  });

  test("org search key enables search when the provider is selected", () => {
    const resolved = resolveWebSearchProviders(deploy(), {
      searchApiKey: "org-tavily",
    });
    expect(resolved.webSearchProvider?.name).toBe("tavily");
  });

  test.each(["", "  "])(
    "a blank firm credential remains unavailable (%j)",
    (key) => {
      const resolved = resolveWebSearchProviders(
        deploy({ platformSearchApiKey: "shared" }),
        { searchApiKey: key, fetchApiKey: key },
      );
      expect(resolved.webSearchProvider).toBeNull();
      expect(resolved.urlFetcher).toBeNull();
    },
  );

  test("platform key is the fallback when the org has no key", () => {
    const resolved = resolveWebSearchProviders(
      deploy({ platformSearchApiKey: "platform-tavily" }),
    );
    expect(resolved.webSearchProvider?.name).toBe("tavily");
  });

  test("search is unavailable when neither an org nor platform key exists", () => {
    expect(resolveWebSearchProviders(deploy()).webSearchProvider).toBeNull();
  });

  test("no search provider selected means no search even with a key", () => {
    const resolved = resolveWebSearchProviders(
      deploy({ searchProvider: undefined }),
      { searchApiKey: "org" },
    );
    expect(resolved.webSearchProvider).toBeNull();
  });

  test("jina fetcher is available keyless once the provider is selected", () => {
    expect(resolveWebSearchProviders(deploy()).urlFetcher?.name).toBe("jina");
  });

  test("no fetch provider selected means the built-in reader", () => {
    expect(
      resolveWebSearchProviders(deploy({ fetchProvider: undefined })).urlFetcher
        ?.name,
    ).toBe("native");
  });

  test("an org fetch key alone does not switch the reader to Jina", () => {
    expect(
      resolveWebSearchProviders(deploy({ fetchProvider: undefined }), {
        fetchApiKey: "org-jina",
      }).urlFetcher?.name,
    ).toBe("native");
  });
});

describe("maskWebSearchKey", () => {
  test("exposes only the first 8 chars and never the tail", () => {
    const masked = maskWebSearchKey("tvly-abcdef0123456789");
    expect(masked.startsWith("tvly-abc")).toBe(true);
    expect(masked).not.toContain("def0123456789");
    expect(masked).toContain("****************");
  });
});

describe("firm service choices", () => {
  const installation = deploy({
    exaEnabled: true,
    platformSearchApiKey: "shared-tavily",
    platformFetchApiKey: "shared-jina",
  });
  const choices = { searchService: "exa", readService: "exa" } as const;
  const exa = { apiKey: "firm-exa", region: "eu" } as const;

  test("an explicit choice never borrows a different supplier's key", () => {
    const resolved = resolveWebSearchProviders(installation, {
      choices,
      searchApiKey: "firm-tavily",
      fetchApiKey: "firm-jina",
    });
    expect(resolved.webSearchProvider).toBeNull();
    expect(resolved.urlFetcher).toBeNull();
  });

  test("deployment restrictions do not silently substitute the default", () => {
    const resolved = resolveWebSearchProviders(
      { ...installation, exaEnabled: false },
      { choices, exa },
    );
    expect(resolved.webSearchProvider).toBeNull();
    expect(resolved.urlFetcher).toBeNull();
  });

  test("a saved key does not select either job", () => {
    const original = resolveWebSearchProviders(installation, { exa });
    expect(original.webSearchProvider?.name).toBe("tavily");
    expect(original.urlFetcher?.name).toBe("jina");
    const search = resolveWebSearchProviders(installation, {
      choices: { ...choices, readService: null },
      exa,
    });
    expect(search.webSearchProvider?.name).toBe("exa");
    expect(search.urlFetcher?.name).toBe("jina");
    const read = resolveWebSearchProviders(installation, {
      choices: { ...choices, searchService: null },
      exa,
    });
    expect(read.webSearchProvider?.name).toBe("tavily");
    expect(read.urlFetcher?.name).toBe("exa");
  });
});

const firm = toSafeId<"organization">("fixture-org");
const savedSettings = {
  practiceJurisdictions: [],
  nativeToolOverrides: {},
  searchService: null,
  readService: null,
  translateService: null,
  exaSupplier: null,
  exaCiphertext: null,
  exaIv: null,
  exaRegion: null,
  webSearchApiKeyEncrypted: null,
  webSearchApiKeyIv: null,
  urlFetchApiKeyEncrypted: null,
  urlFetchApiKeyIv: null,
  deeplApiKeyEncrypted: null,
  deeplApiKeyIv: null,
};
test("reading requires permitted, configured search while retaining its selection", async () => {
  const shared = deploy({ platformSearchApiKey: "fixture-shared" });
  expect(
    (await toolServiceSettings(deploy(), undefined, firm)).read,
  ).toMatchObject({ selected: "jina", available: false });
  expect(
    (await toolServiceSettings(shared, undefined, firm)).read.available,
  ).toBe(true);
  const disabled = {
    ...savedSettings,
    nativeToolOverrides: { "web-search": false },
  };
  expect(await hasWebSearchCapability(firm, disabled, shared)).toBe(true);
  expect(
    (await toolServiceSettings(shared, disabled, firm)).search.available,
  ).toBe(false);
  expect(
    (await toolServiceSettings(shared, disabled, firm)).read.available,
  ).toBe(false);
  expect(
    (
      await toolServiceSettings(
        { ...shared, featureEnabled: false },
        undefined,
        firm,
      )
    ).search.available,
  ).toBe(false);
});
test("discovery distinguishes a saved key from an available reader", async () => {
  const shared = deploy({
    platformSearchApiKey: "fixture-search",
    platformFetchApiKey: "fixture-reader",
  });
  const damaged = await toolServiceSettings(
    shared,
    {
      ...savedSettings,
      urlFetchApiKeyEncrypted: Buffer.from("invalid"),
      urlFetchApiKeyIv: Buffer.from("invalid"),
    },
    firm,
  );
  expect(damaged.search.available).toBe(true);
  expect(damaged.read).toMatchObject({
    available: false,
    selected: "jina",
    options: [{ id: "jina", hasFirmKey: true, sharedAvailable: true }],
  });
  const incomplete = await toolServiceSettings(
    shared,
    { ...savedSettings, webSearchApiKeyIv: Buffer.from("invalid") },
    firm,
  );
  expect(incomplete.search.available).toBe(false);
  expect(incomplete.read.available).toBe(false);
});
test("an unavailable or unreadable reader leaves independent search intact", async () => {
  for (const exaEnabled of [false, true]) {
    const providers = await resolveWebSearchProvidersFromOrgSettingsRow(
      toSafeId<"organization">("fixture-org"),
      {
        ...savedSettings,
        readService: "exa",
        exaSupplier: "exa",
        exaRegion: "eu",
        exaCiphertext: Buffer.from("invalid"),
        exaIv: Buffer.alloc(12, 1),
      },
      deploy({ exaEnabled, platformSearchApiKey: "fixture-search" }),
    );
    expect(providers.webSearchProvider?.name).toBe("tavily");
    expect(providers.urlFetcher).toBeNull();
  }
});

test("a saved blank translation key is unavailable", async () => {
  const { ciphertext, iv } = await encryptContent(firm, "   ");
  const settings = await toolServiceSettings(
    deploy(),
    {
      ...savedSettings,
      deeplApiKeyEncrypted: ciphertext,
      deeplApiKeyIv: iv,
    },
    firm,
  );
  expect(settings.translate.available).toBe(false);
  expect(settings.translate.options[0]?.hasFirmKey).toBe(true);
});

test("context estimates include only the resolved web tools", () => {
  const shared = deploy({ platformSearchApiKey: "shared" });
  expect(webResearchMode(resolveWebSearchProviders(deploy()))).toBe("none");
  expect(
    webResearchMode(
      resolveWebSearchProviders(shared, { readUnreadable: true }),
    ),
  ).toBe("search");
  expect(webResearchMode(resolveWebSearchProviders(shared))).toBe(
    "search_and_fetch",
  );
});
