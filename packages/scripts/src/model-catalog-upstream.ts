import { Result } from "better-result";

/**
 * Nightly validation: every model ID stella offers must still exist —
 * and not be deprecated — upstream.
 *
 * Providers retire and rename models on their own schedules. When a
 * model in `@stll/ai-catalog` is shut down, a user's request 400s at
 * runtime and nobody finds out until they complain. This check turns
 * that silent failure into a loud CI failure, using live, public,
 * keyless listings.
 *
 * Five signals:
 *  1. Discovery — every newly released, general-purpose first-party model
 *     must be offered or carry an exact, dated review disposition. This is
 *     the reverse check the picker previously lacked: upstream additions now
 *     fail CI instead of remaining invisible.
 *  2. Deprecation — models.dev publishes first-party provider catalogs
 *     (google/openai/anthropic/mistral) keyed by the provider-native ID
 *     with a `status: "deprecated"` marker. A deprecated model still
 *     answers for now but is on its way out; flagging it gives us lead
 *     time to migrate before the hard shutdown. (This is exactly the
 *     `gemini-3.1-flash-lite-preview` case: still listed everywhere,
 *     but marked deprecated.)
 *  3. Existence — OpenRouter slugs are checked for presence against
 *     OpenRouter's routing API; future non-first-party providers can
 *     fall back to the full upstream model set.
 *  4. Request capabilities — the per-model `MODEL_REASONING_EFFORTS`
 *     `MODEL_TEMPERATURE_POLICIES`, and document-input declarations are
 *     compared against models.dev `reasoning_options`, `temperature`, and
 *     `modalities.input`
 *     (first-party and openrouter catalogs), so a model that starts
 *     requiring reasoning, changes effort tiers, or flips temperature
 *     support fails CI before a stale declaration lets request
 *     construction send a parameter the model rejects.
 *  5. Transcription — each OpenRouter endpoint's transcription listing
 *     (absent from the text listing) is compared with the transcription
 *     catalog: dropped models, moved prices, newly served regions, lost
 *     zero data retention, and unreviewed zero-retention models.
 *
 * Aggregators lag on brand-new models, and a model we offer may be
 * deprecated upstream while we still intend to serve it until shutdown.
 * Either case is parked in ACKNOWLEDGED (with a dated note) so the
 * check stays green until the real removal — which it then catches.
 *
 * Usage: bun packages/scripts/src/model-catalog-upstream.ts
 */
import {
  BYOK_DOCUMENT_INPUT_MODEL_OPTIONS,
  BYOK_MODEL_OPTIONS,
  CAPABILITY_OVERRIDES,
  DOCUMENT_INPUT_OVERRIDES,
  FIRST_PARTY_MODEL_PROVIDERS,
  MODEL_REASONING_EFFORTS,
  MODEL_TEMPERATURE_POLICIES,
} from "@stll/ai-catalog";
import type { FirstPartyModelProvider } from "@stll/ai-catalog";
import { MODEL_DEFAULTS_LEDGER } from "@stll/ai-catalog/model-defaults-ledger";

import {
  parseUpstreamCapabilities,
  validateCapabilities,
} from "./model-catalog-capabilities";
import type {
  CapabilityFailure,
  CatalogEntry,
  UpstreamCapabilities,
} from "./model-catalog-capabilities";
import {
  findUnreviewedModels,
  isPickerRelevantUpstreamModel,
} from "./model-catalog-discovery";
import type { UpstreamDiscoveryModel } from "./model-catalog-discovery";
import {
  isModelRateSnapshotCurrent,
  parseModelsDevRateRecords,
} from "./model-catalog-rates-gen";
import {
  loadTranscriptionFindings,
  printTranscriptionFindings,
} from "./model-catalog-transcription";

const FETCH_TIMEOUT_MS = 15_000;

/**
 * Known exceptions the check should not fail on, keyed by provider and
 * canonical model form. Use for: (a) a model offered ahead of
 * aggregator indexing, or (b) a model deprecated upstream that we
 * deliberately keep serving until its shutdown date. Always leave a
 * dated note; never park an ID to hide a real removal.
 */
type AcknowledgementKey = `${string}:${string}`;

// Seed with acknowledgementKey() forms, e.g.
//   ACKNOWLEDGED.add("openai:gpt56nano"); // added 2026-06-05, not yet indexed
const ACKNOWLEDGED = new Set<AcknowledgementKey>();

/**
 * Catalog providers whose IDs map 1:1 to a models.dev first-party
 * catalog (same key, same native ID), so we can read its authoritative
 * `status` field. The values are also the models.dev provider keys.
 */
const MODELS_DEV_PROVIDER = {
  google: "google",
  openai: "openai",
  anthropic: "anthropic",
  mistral: "mistral",
} as const satisfies Record<FirstPartyModelProvider, string>;

// Widened view for runtime provider strings; the declaration above keeps the
// compile-time exhaustiveness check for every first-party provider.
const MODELS_DEV_PROVIDER_BY_NAME: Readonly<Record<string, string>> =
  MODELS_DEV_PROVIDER;

const isFirstPartyModelProvider = (
  provider: string,
): provider is FirstPartyModelProvider =>
  FIRST_PARTY_MODEL_PROVIDERS.some((candidate) => candidate === provider);

/**
 * Providers whose reasoning capability is checkable against models.dev.
 * Extends the first-party set with `openrouter`, whose models.dev
 * catalog publishes the OpenRouter-normalized `reasoning_options` per
 * slug (the values OpenRouter actually accepts, which is what stella
 * sends).
 */
const CAPABILITY_CHECK_PROVIDERS: Record<string, string> = {
  ...MODELS_DEV_PROVIDER,
  openrouter: "openrouter",
  bedrock: "amazon-bedrock",
};

/**
 * Providers whose offered IDs are not checked for existence against the
 * public OpenRouter/models.dev lists used by this script. Azure, Hugging Face
 * and OpenAI-compatible IDs are the customer's own model names. Bedrock rates
 * and capabilities are checked separately against models.dev, including
 * reviewed routing-ID aliases.
 */
const CUSTOM_ID_PROVIDERS = new Set([
  "azure_foundry",
  "bedrock",
  "huggingface",
  "openai_compatible",
]);

/** Punctuation/case-insensitive form so `claude-opus-4-8`, */
/** `claude-opus-4.8`, and `anthropic/claude-opus-4.8` all match. */
const canonical = (modelId: string): string => {
  const slug = modelId.includes("/")
    ? (modelId.split("/").at(-1) ?? modelId)
    : modelId;
  return slug.toLowerCase().replace(/[.\-_]/gu, "");
};

/** OpenRouter route form, keeping the provider prefix significant. */
const canonicalOpenRouterId = (modelId: string): string =>
  modelId.toLowerCase().replace(/[.\-_]/gu, "");

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isUnknownArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

const acknowledgementKey = ({
  provider,
  modelId,
}: CatalogEntry): AcknowledgementKey => {
  const id =
    provider === "openrouter"
      ? canonicalOpenRouterId(modelId)
      : canonical(modelId);
  return `${provider}:${id}`;
};

/**
 * Native provider aliases that models.dev does not expose as exact
 * catalog keys. Example: Mistral's docs use `mistral-medium-3-5`,
 * while models.dev currently indexes nearby dated Mistral keys. Keep
 * this provider-scoped, exact, and dated.
 */
const FIRST_PARTY_ALIAS_FALLBACK = new Set<AcknowledgementKey>([
  "mistral:mistralmedium35", // added 2026-06-05; Mistral Medium 3.5 API alias
]);

const collectCatalogEntries = (): CatalogEntry[] => {
  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();

  const add = (provider: string, modelId: string) => {
    if (CUSTOM_ID_PROVIDERS.has(provider)) {
      return;
    }
    const key = `${provider}::${modelId}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    entries.push({ provider, modelId });
  };

  for (const [provider, models] of Object.entries(BYOK_MODEL_OPTIONS)) {
    for (const modelId of models) {
      add(provider, modelId);
    }
  }
  for (const defaults of Object.values(MODEL_DEFAULTS_LEDGER)) {
    for (const [provider, entry] of Object.entries(defaults)) {
      if (entry.kind === "candidate") {
        add(provider, entry.candidate.modelId);
      }
    }
  }

  return entries;
};

const asMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

type FetchResult = { ok: true; body: unknown } | { ok: false; reason: string };

const fetchJson = async (url: string): Promise<FetchResult> => {
  const fetched = await Result.tryPromise({
    try: async (): Promise<FetchResult> => {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        return { ok: false, reason: `responded ${response.status}` };
      }
      const body: unknown = await response.json();
      return { ok: true, body };
    },
    catch: (error) => error,
  });
  if (Result.isError(fetched)) {
    return { ok: false, reason: asMessage(fetched.error) };
  }
  return fetched.value;
};

type Upstream = {
  /** Exact OpenRouter slugs, lowercased. */
  openrouterSlugs: Set<string>;
  /** canonical() of OpenRouter slugs only. */
  openrouterCanon: Set<string>;
  /** canonical() of every id seen anywhere (existence fallback). */
  canonAll: Set<string>;
  /** `${provider}:${nativeId}` present in a first-party models.dev catalog. */
  firstPartyPresent: Set<string>;
  /** `${provider}:${nativeId}` marked `status: "deprecated"` upstream. */
  firstPartyDeprecated: Set<string>;
  /** `${modelsDevProvider}:${nativeId}` → raw models.dev rate records. */
  rateRecords: ReadonlyMap<string, unknown>;
  /**
   * `${provider}:${id}` → upstream reasoning metadata (first-party
   * catalogs plus the models.dev openrouter catalog).
   */
  capabilityMeta: Map<string, UpstreamCapabilities>;
  /** First-party metadata used to discover newly launched picker models. */
  discoveryModels: UpstreamDiscoveryModel[];
  /** OpenRouter listing was fetched and parsed. */
  openrouterReachable: boolean;
  /** models.dev listing was fetched and parsed. */
  modelsDevReachable: boolean;
};

const loadUpstream = async (): Promise<Upstream> => {
  const openrouterSlugs = new Set<string>();
  const openrouterCanon = new Set<string>();
  const canonAll = new Set<string>();
  const firstPartyPresent = new Set<string>();
  const firstPartyDeprecated = new Set<string>();
  let rateRecords: ReadonlyMap<string, unknown> = new Map();
  const capabilityMeta = new Map<string, UpstreamCapabilities>();
  const discoveryModels: UpstreamDiscoveryModel[] = [];
  let openrouterReachable = false;
  let modelsDevReachable = false;

  const openrouter = await fetchJson("https://openrouter.ai/api/v1/models");
  if (openrouter.ok) {
    openrouterReachable = true;
    const rawData = isObject(openrouter.body)
      ? openrouter.body["data"]
      : undefined;
    const data = isUnknownArray(rawData) ? rawData : [];
    for (const item of data) {
      if (isObject(item) && typeof item["id"] === "string") {
        const id = item["id"].toLowerCase();
        openrouterSlugs.add(id);
        openrouterCanon.add(canonicalOpenRouterId(id));
        canonAll.add(canonical(id));
      }
    }
    console.log(`  OpenRouter: ${openrouterSlugs.size} models`);
  } else {
    console.warn(`  OpenRouter: unreachable (${openrouter.reason})`);
  }

  const modelsDev = await fetchJson("https://models.dev/api.json");
  if (modelsDev.ok && isObject(modelsDev.body)) {
    modelsDevReachable = true;
    rateRecords = parseModelsDevRateRecords(modelsDev.body);
    let count = 0;
    for (const [providerKey, providerVal] of Object.entries(modelsDev.body)) {
      if (!isObject(providerVal) || !isObject(providerVal["models"])) {
        continue;
      }
      const isFirstParty = isFirstPartyModelProvider(providerKey);
      for (const [modelId, modelVal] of Object.entries(providerVal["models"])) {
        canonAll.add(canonical(modelId));
        count += 1;
        if (
          isFirstParty ||
          providerKey === "openrouter" ||
          providerKey === "amazon-bedrock"
        ) {
          const capabilities = parseUpstreamCapabilities(modelVal);
          if (capabilities !== null) {
            capabilityMeta.set(`${providerKey}:${modelId}`, capabilities);
          }
        }
        if (!isFirstParty) {
          continue;
        }
        const modelObject = isObject(modelVal) ? modelVal : {};
        const modalities = isObject(modelObject["modalities"])
          ? modelObject["modalities"]
          : {};
        const rawOutputModalities = isUnknownArray(modalities["output"])
          ? modalities["output"]
          : [];
        discoveryModels.push({
          provider: providerKey,
          modelId,
          releaseDate:
            typeof modelObject["release_date"] === "string"
              ? modelObject["release_date"]
              : null,
          status:
            typeof modelObject["status"] === "string"
              ? modelObject["status"]
              : null,
          toolCall:
            typeof modelObject["tool_call"] === "boolean"
              ? modelObject["tool_call"]
              : null,
          structuredOutput:
            typeof modelObject["structured_output"] === "boolean"
              ? modelObject["structured_output"]
              : null,
          outputModalities: rawOutputModalities.filter(
            (modality): modality is string => typeof modality === "string",
          ),
        });
        const key = `${providerKey}:${modelId}`;
        firstPartyPresent.add(key);
        if (isObject(modelVal) && modelVal["status"] === "deprecated") {
          firstPartyDeprecated.add(key);
        }
      }
    }
    console.log(`  models.dev: ${count} models`);
  } else if (!modelsDev.ok) {
    console.warn(`  models.dev: unreachable (${modelsDev.reason})`);
  }

  return {
    openrouterSlugs,
    openrouterCanon,
    canonAll,
    firstPartyPresent,
    firstPartyDeprecated,
    rateRecords,
    capabilityMeta,
    discoveryModels,
    openrouterReachable,
    modelsDevReachable,
  };
};

type Verdict =
  | { kind: "ok" }
  | { kind: "deprecated"; detail: string }
  | { kind: "missing"; detail: string }
  | { kind: "unverified"; detail: string };

const classify = (entry: CatalogEntry, upstream: Upstream): Verdict => {
  const { provider, modelId } = entry;

  // OpenRouter slugs: OpenRouter's own API is authoritative for what it
  // still routes (it drops dead routes). Exact match, canonical fallback.
  if (provider === "openrouter") {
    if (!upstream.openrouterReachable) {
      return { kind: "unverified", detail: "OpenRouter listing unreachable" };
    }
    if (
      upstream.openrouterSlugs.has(modelId.toLowerCase()) ||
      upstream.openrouterCanon.has(canonicalOpenRouterId(modelId))
    ) {
      return { kind: "ok" };
    }
    return { kind: "missing", detail: "not routed by OpenRouter" };
  }

  // Native providers with a first-party models.dev catalog: read the
  // authoritative `status` field.
  const mdProvider = MODELS_DEV_PROVIDER_BY_NAME[provider];
  if (mdProvider !== undefined) {
    if (!upstream.modelsDevReachable) {
      return { kind: "unverified", detail: "models.dev listing unreachable" };
    }
    const key = `${mdProvider}:${modelId}`;
    if (upstream.firstPartyDeprecated.has(key)) {
      return { kind: "deprecated", detail: "models.dev status=deprecated" };
    }
    if (upstream.firstPartyPresent.has(key)) {
      return { kind: "ok" };
    }
    if (
      FIRST_PARTY_ALIAS_FALLBACK.has(acknowledgementKey(entry)) &&
      upstream.canonAll.has(canonical(modelId))
    ) {
      return { kind: "ok" };
    }
    return {
      kind: "missing",
      detail: "absent from models.dev first-party catalog",
    };
  }

  // Future non-first-party providers can fall back to existence in any
  // reachable upstream listing.
  if (upstream.canonAll.has(canonical(modelId))) {
    return { kind: "ok" };
  }
  return { kind: "missing", detail: "absent from every upstream listing" };
};

const main = async (): Promise<void> => {
  console.log("Validating offered model IDs against upstream listings…");
  const upstream = await loadUpstream();

  const transcriptionFindings = await loadTranscriptionFindings(fetchJson);

  const entries = collectCatalogEntries();
  const pickerRelevantUpstreamModels = upstream.modelsDevReachable
    ? upstream.discoveryModels.filter(isPickerRelevantUpstreamModel)
    : [];
  const discoveryFailures = upstream.modelsDevReachable
    ? findUnreviewedModels({
        upstream: upstream.discoveryModels,
        offered: BYOK_MODEL_OPTIONS,
      })
    : [];
  const failures: { entry: CatalogEntry; verdict: Verdict }[] = [];
  const unverified: { entry: CatalogEntry; verdict: Verdict }[] = [];

  for (const entry of entries) {
    const verdict = classify(entry, upstream);
    if (verdict.kind === "ok") {
      continue;
    }
    if (verdict.kind === "unverified") {
      unverified.push({ entry, verdict });
      continue;
    }
    // ACKNOWLEDGED is intentionally empty by default — it's the
    // set maintainers use to park a known new/deprecated model, so an
    // empty default is correct, not dead code.

    if (ACKNOWLEDGED.has(acknowledgementKey(entry))) {
      console.log(
        `  · acknowledged ${verdict.kind} ${entry.provider} / ${entry.modelId}`,
      );
      continue;
    }
    failures.push({ entry, verdict });
  }

  const rateSnapshotCurrent = upstream.modelsDevReachable
    ? await isModelRateSnapshotCurrent(upstream.rateRecords)
    : true;
  if (!upstream.modelsDevReachable) {
    console.warn(
      "  ⚠ rate-table validation skipped: models.dev listing unreachable",
    );
  }

  const capabilityFailures: CapabilityFailure[] = [];
  if (upstream.modelsDevReachable) {
    // Bedrock ids are excluded from the existence entries
    // (CUSTOM_ID_PROVIDERS) but their generated capability rows come
    // from the models.dev amazon-bedrock catalog, so include them in
    // the capability drift check; override-declared ids (absent
    // upstream by definition) are skipped inside the validator.
    const capabilityEntries = [
      ...entries,
      ...BYOK_MODEL_OPTIONS.bedrock.map((modelId) => ({
        provider: "bedrock",
        modelId,
      })),
    ];
    const capabilityCheck = validateCapabilities({
      entries: capabilityEntries,
      checkableProviders: CAPABILITY_CHECK_PROVIDERS,
      upstream: upstream.capabilityMeta,
      declaredEfforts: MODEL_REASONING_EFFORTS,
      declaredDocumentInputModels: BYOK_DOCUMENT_INPUT_MODEL_OPTIONS,
      declaredTemperaturePolicies: MODEL_TEMPERATURE_POLICIES,
      overriddenIds: new Set(Object.keys(CAPABILITY_OVERRIDES)),
      documentInputOverrides: new Map(
        Object.entries(DOCUMENT_INPUT_OVERRIDES).map(([modelId, override]) => [
          modelId,
          override.supported,
        ]),
      ),
    });
    for (const failure of capabilityCheck.failures) {
      // ACKNOWLEDGED is intentionally empty by default — see the note
      // on the existence loop above.

      if (ACKNOWLEDGED.has(acknowledgementKey(failure.entry))) {
        console.log(
          `  · acknowledged ${failure.label.toLowerCase()} ${failure.entry.provider} / ${failure.entry.modelId}`,
        );
        continue;
      }
      capabilityFailures.push(failure);
    }
    for (const entry of capabilityCheck.skipped) {
      console.warn(
        `  ⚠ capability unverifiable (no upstream capability metadata): ${entry.provider} / ${entry.modelId}`,
      );
    }
  } else {
    console.warn(
      "  ⚠ capability validation skipped: models.dev listing unreachable",
    );
  }

  console.log(`\nChecked ${entries.length} offered model IDs.`);
  if (upstream.modelsDevReachable) {
    console.log(
      `Reviewed ${pickerRelevantUpstreamModels.length} newly released picker-relevant upstream model IDs.`,
    );
  }

  if (unverified.length > 0) {
    console.warn(
      `\n⚠ Skipped ${unverified.length} offered model ID(s) because an upstream source was unavailable:`,
    );
    for (const { entry, verdict } of unverified) {
      const detail = "detail" in verdict ? ` — ${verdict.detail}` : "";
      console.warn(
        `  ⚠ [UNVERIFIED] ${entry.provider} / ${entry.modelId}${detail}`,
      );
    }
  }

  if (entries.length > 0 && unverified.length === entries.length) {
    console.error(
      "\n✗ No offered model IDs were verified because every authoritative source was unavailable.",
    );
    process.exit(1);
  }

  const failureCount =
    discoveryFailures.length +
    failures.length +
    (rateSnapshotCurrent ? 0 : 1) +
    capabilityFailures.length +
    transcriptionFindings.length;
  if (failureCount > 0) {
    console.error(`\n✗ ${failureCount} model catalog issue(s) need attention:`);
    for (const model of discoveryFailures) {
      console.error(
        `  ✗ [NEW] ${model.provider} / ${model.modelId} — released ${model.releaseDate ?? "without a date"}; not offered or reviewed`,
      );
    }
    for (const { entry, verdict } of failures) {
      const label = verdict.kind === "deprecated" ? "DEPRECATED" : "MISSING";
      const detail = "detail" in verdict ? ` — ${verdict.detail}` : "";
      console.error(
        `  ✗ [${label}] ${entry.provider} / ${entry.modelId}${detail}`,
      );
    }
    if (!rateSnapshotCurrent) {
      console.error(
        "  ✗ [RATE SNAPSHOT DRIFT] regenerate model-rates.gen.ts from models.dev",
      );
    }
    for (const { entry, label, detail } of capabilityFailures) {
      console.error(
        `  ✗ [${label}] ${entry.provider} / ${entry.modelId} — ${detail}`,
      );
    }
    printTranscriptionFindings(transcriptionFindings);
    console.error(
      "\nResolve by updating @stll/ai-catalog (offer a discovered model, migrate\n" +
        "off a retired model, or refresh its rates/capabilities), or, if\n" +
        "the divergence is real and deliberate, add the provider-scoped\n" +
        "exact ID to the appropriate reviewed set with a dated note.",
    );
    process.exit(1);
  }

  if (unverified.length > 0) {
    console.log(
      "\n✓ Verified all model IDs whose authoritative source was reachable.",
    );
    return;
  }

  console.log("\n✓ All offered model IDs are present and current upstream.");
};

await main();
