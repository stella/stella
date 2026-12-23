import { panic, Result, TaggedError } from "better-result";
/**
 * Generates `packages/ai-catalog/src/capabilities.gen.ts` — the
 * per-model document-input, image-input, reasoning-effort, temperature policy and
 * output-limit maps
 * from models.dev plus reviewed provider corrections and policy cutovers.
 *
 * Rules enforced here (each one turns a class of catalog mistakes
 * into a loud generation failure):
 *  - every offered BYOK model must be covered by upstream data or by
 *    an explicit dated override (`capabilities-overrides.ts`);
 *  - an override for a model the upstream source covers is rejected,
 *    so manual data can never shadow sourced data;
 *  - document-input support follows live modality metadata unless a dated
 *    source correction exists, and a correction is rejected once upstream
 *    agrees;
 *  - an upstream effort keyword outside the `REASONING_EFFORTS`
 *    ladder is rejected, forcing a reviewed ladder extension;
 *  - a model without tool calling is rejected: every role sends tool
 *    definitions or structured output, which some adapters implement
 *    as a forced tool call, so such a model cannot serve any role.
 *
 * The emitted module keeps the compile-time exhaustiveness guarantee
 * (`satisfies Record<OfferedBYOKModelId, …>`): offering a new model
 * without regenerating fails typecheck, and regenerating pulls the
 * new model's capabilities from the source.
 *
 * Usage:
 *   bun packages/scripts/src/model-catalog-capabilities-gen.ts --from-snapshot
 *   bun packages/scripts/src/model-catalog-capabilities-gen.ts --check
 */
import path from "node:path";

import {
  BYOK_MODEL_OPTIONS,
  CAPABILITY_OVERRIDES,
  DOCUMENT_INPUT_OVERRIDES,
  IMAGE_INPUT_OVERRIDES,
  providerAcceptsSamplingField,
  REASONING_EFFORTS,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type {
  BYOKProvider,
  CapabilityOverride,
  DocumentInputOverride,
  ImageInputCapability,
  ImageInputOverride,
  ImageInputOverrides,
  ReasoningEffort,
  TemperaturePolicy,
} from "@stll/ai-catalog";
import { Temporal } from "@stll/time";

import {
  ISO_DATE_PATTERN,
  parseOpenRouterReasoningDefaults,
  parseUpstreamCapabilities,
  resolveTemperaturePolicy,
} from "./model-catalog-capabilities";
import type {
  OpenRouterReasoningDefaults,
  UpstreamCapabilities,
} from "./model-catalog-capabilities";
import { formatInteger } from "./model-catalog-rates-gen";
import {
  loadModelCatalogSnapshot,
  MODELS_DEV_KEY_BY_PROVIDER,
} from "./model-catalog-snapshot";
import { assertOfflineCheckPreload } from "./offline-check-startup";

const OUTPUT_PATH = path.resolve(
  import.meta.dir,
  "../../ai-catalog/src/capabilities.gen.ts",
);

const REASONING_EFFORT_LADDER: readonly string[] = REASONING_EFFORTS;

const isReasoningEffort = (value: string): value is ReasoningEffort =>
  REASONING_EFFORT_LADDER.includes(value);

// Widened views for runtime-string lookups.
const OVERRIDE_BY_ID: Partial<Record<string, CapabilityOverride>> =
  CAPABILITY_OVERRIDES;
const DOCUMENT_INPUT_OVERRIDE_BY_ID: Partial<
  Record<string, DocumentInputOverride>
> = DOCUMENT_INPUT_OVERRIDES;

const resolveImageInputCapability = (
  inputModalities: readonly string[] | null,
  override: ImageInputOverride | undefined,
): ImageInputCapability => {
  if (override !== undefined) {
    if (
      inputModalities !== null &&
      override.supported === inputModalities.includes("image")
    ) {
      return panic(
        "Image-input override now agrees with models.dev; delete the override so sourced data wins",
      );
    }
    return override.supported ? "supported" : "unsupported";
  }
  if (inputModalities === null) {
    return "unknown";
  }
  return inputModalities.includes("image") ? "supported" : "unsupported";
};

export type CapabilityRow = {
  defaultReasoningEffort: ReasoningEffort | null;
  documentInput: boolean;
  imageInput: ImageInputCapability;
  imageInputOverrideReason: string | null;
  documentInputOverrideReason: string | null;
  modelId: string;
  provider: BYOKProvider;
  efforts: readonly ReasoningEffort[] | null;
  /** The most output tokens one response may carry. */
  outputTokens: number;
  /** The day the provider released the model, or null when unpublished. */
  releaseDate: string | null;
  temperaturePolicy: TemperaturePolicy;
  overrideReason: string | null;
};

export type BuildCapabilityRowsOptions = {
  /** OpenRouter model id → the concrete effort used when omitted. */
  openRouterDefaults: OpenRouterReasoningDefaults;
  imageInputOverrides?: ImageInputOverrides;
  /** `${modelsDevKey}:${modelId}` → upstream capability metadata. */
  upstream: ReadonlyMap<string, UpstreamCapabilities>;
};

/** Some records name only a month; without a real calendar day, no date. */
const releaseDayOf = (releaseDate: string | null): string | null =>
  releaseDate !== null &&
  ISO_DATE_PATTERN.test(releaseDate) &&
  Result.try(() => Temporal.PlainDate.from(releaseDate)).isOk()
    ? releaseDate
    : null;

/**
 * Resolve every offered BYOK model to a capability row, in catalog
 * declaration order. Throws with an actionable message on any gap or
 * conflict; a successful run proves full sourced coverage.
 */
export const buildCapabilityRows = ({
  openRouterDefaults,
  upstream,
  imageInputOverrides = IMAGE_INPUT_OVERRIDES,
}: BuildCapabilityRowsOptions): CapabilityRow[] => {
  const rows: CapabilityRow[] = [];
  const imageOverrides: Partial<
    Record<BYOKProvider, Partial<Record<string, ImageInputOverride>>>
  > = imageInputOverrides;
  for (const provider of TANSTACK_AI_PROVIDERS) {
    const mdKey = MODELS_DEV_KEY_BY_PROVIDER[provider];
    for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
      const record = upstream.get(`${mdKey}:${modelId}`);
      const override = OVERRIDE_BY_ID[modelId];
      const imageOverride = imageOverrides[provider]?.[modelId];
      const imageInput = resolveImageInputCapability(
        record?.inputModalities ?? null,
        imageOverride,
      );
      const imageInputOverrideReason = imageOverride?.reason ?? null;
      const documentInputOverride = DOCUMENT_INPUT_OVERRIDE_BY_ID[modelId];
      if (record !== undefined && override !== undefined) {
        panic(
          `${provider}/${modelId}: override present but models.dev covers ` +
            "this model; delete the override so sourced data wins",
        );
      }
      if (record === undefined) {
        if (override === undefined) {
          return panic(
            `${provider}/${modelId}: absent from models.dev (${mdKey}) and ` +
              "no CAPABILITY_OVERRIDES entry; add a dated override or drop " +
              "the model",
          );
        }
        if (documentInputOverride !== undefined) {
          return panic(
            `${provider}/${modelId}: CAPABILITY_OVERRIDES and ` +
              "DOCUMENT_INPUT_OVERRIDES both cover a model absent from " +
              "models.dev; delete the shadowed document-input override",
          );
        }
        rows.push({
          defaultReasoningEffort: null,
          documentInput: override.documentInput,
          imageInput,
          imageInputOverrideReason,
          documentInputOverrideReason: override.documentInputReason,
          modelId,
          provider,
          efforts: override.reasoningEfforts,
          outputTokens: override.outputTokens,
          releaseDate: null,
          temperaturePolicy:
            override.temperatureSupported &&
            providerAcceptsSamplingField(provider, "temperature")
              ? "emit"
              : "omit",
          overrideReason: override.reason,
        });
        continue;
      }
      const effortValues = record.reasoning ? record.effortValues : null;
      let efforts: ReasoningEffort[] | null = null;
      if (effortValues !== null) {
        efforts = [];
        for (const value of effortValues) {
          if (!isReasoningEffort(value)) {
            return panic(
              `${provider}/${modelId}: upstream effort "${value}" is not in ` +
                "the REASONING_EFFORTS ladder; extend the ladder (reviewed " +
                "type change) before regenerating",
            );
          }
          efforts.push(value);
        }
      }
      if (record.toolCall === null) {
        return panic(
          `${provider}/${modelId}: models.dev record lacks the tool_call ` +
            "field; investigate upstream before regenerating",
        );
      }
      if (!record.toolCall) {
        return panic(
          `${provider}/${modelId}: models.dev reports no tool calling; no ` +
            "model role can use it, so drop it from BYOK_MODEL_OPTIONS",
        );
      }
      if (record.outputTokens === null) {
        return panic(
          `${provider}/${modelId}: models.dev record lacks limit.output; ` +
            "investigate upstream before regenerating",
        );
      }
      if (record.temperature === null) {
        return panic(
          `${provider}/${modelId}: models.dev record lacks the temperature ` +
            "field; investigate upstream before regenerating",
        );
      }
      if (
        record.inputModalities === null &&
        documentInputOverride === undefined
      ) {
        return panic(
          `${provider}/${modelId}: models.dev record lacks modalities.input; ` +
            "add a dated DOCUMENT_INPUT_OVERRIDES entry before regenerating",
        );
      }
      const upstreamDocumentInput =
        record.inputModalities?.includes("pdf") ?? false;
      if (
        documentInputOverride !== undefined &&
        record.inputModalities !== null &&
        documentInputOverride.supported === upstreamDocumentInput
      ) {
        return panic(
          `${provider}/${modelId}: document-input override now agrees with ` +
            "models.dev; delete the override so sourced data wins",
        );
      }
      const openRouterDefault =
        provider === "openrouter" ? openRouterDefaults.get(modelId) : undefined;
      if (
        openRouterDefault !== undefined &&
        !isReasoningEffort(openRouterDefault)
      ) {
        return panic(
          `${provider}/${modelId}: OpenRouter default effort ` +
            `"${openRouterDefault}" is not in the REASONING_EFFORTS ladder`,
        );
      }
      if (
        provider === "openrouter" &&
        efforts !== null &&
        openRouterDefault === undefined
      ) {
        return panic(
          `${provider}/${modelId}: OpenRouter exposes effort control but ` +
            "publishes no default_effort",
        );
      }
      if (
        openRouterDefault !== undefined &&
        (efforts === null || !efforts.includes(openRouterDefault))
      ) {
        return panic(
          `${provider}/${modelId}: OpenRouter default effort ` +
            `"${openRouterDefault}" is absent from its supported effort set`,
        );
      }
      rows.push({
        defaultReasoningEffort: openRouterDefault ?? null,
        imageInput,
        imageInputOverrideReason,
        documentInput:
          documentInputOverride?.supported ?? upstreamDocumentInput,
        documentInputOverrideReason: documentInputOverride?.reason ?? null,
        modelId,
        provider,
        efforts,
        outputTokens: record.outputTokens,
        releaseDate: releaseDayOf(record.releaseDate),
        temperaturePolicy: resolveTemperaturePolicy({
          modelId,
          provider,
          releaseDate: record.releaseDate,
          upstreamSupportsTemperature: record.temperature,
        }),
        overrideReason: null,
      });
    }
  }
  return rows;
};

const renderEfforts = (efforts: readonly ReasoningEffort[] | null): string =>
  efforts === null
    ? "null"
    : `[${efforts.map((effort) => `"${effort}"`).join(", ")}]`;

const renderDefaultEffort = (effort: ReasoningEffort | null): string =>
  effort === null ? "null" : `"${effort}"`;

/** Render the generated module source. Deterministic for stable diffs. */
export const renderCapabilitiesModule = (rows: CapabilityRow[]): string => {
  const effortLines = rows.map((row) => {
    const comment =
      row.overrideReason === null
        ? ""
        : `  // override: ${row.overrideReason}\n`;
    return `${comment}  "${row.modelId}": ${renderEfforts(row.efforts)},`;
  });
  const releaseDateLines = rows.map(
    (row) =>
      `  "${row.modelId}": ${row.releaseDate === null ? "null" : `"${row.releaseDate}"`},`,
  );
  const temperaturePolicyLines = rows.map(
    (row) => `  "${row.modelId}": "${row.temperaturePolicy}",`,
  );
  const outputTokenLines = rows.map(
    (row) => `  "${row.modelId}": ${formatInteger(row.outputTokens)},`,
  );
  const defaultEffortLines = rows.map(
    (row) =>
      `  "${row.modelId}": ${renderDefaultEffort(row.defaultReasoningEffort)},`,
  );
  const imageInputProviderLines = TANSTACK_AI_PROVIDERS.map((provider) => {
    const modelLines = rows
      .filter((row) => row.provider === provider)
      .map((row) => {
        const comment =
          row.imageInputOverrideReason === null
            ? ""
            : `    // override: ${row.imageInputOverrideReason}\n`;
        return `${comment}    "${row.modelId}": "${row.imageInput}",`;
      });
    return `  ${provider}: {\n${modelLines.join("\n")}\n  },`;
  });
  const documentInputProviderLines = TANSTACK_AI_PROVIDERS.map((provider) => {
    const modelLines = rows
      .filter((row) => row.provider === provider && row.documentInput)
      .map((row) => {
        const comment =
          row.documentInputOverrideReason === null
            ? ""
            : `    // override: ${row.documentInputOverrideReason}\n`;
        return `${comment}    "${row.modelId}",`;
      });
    if (modelLines.length === 0) {
      return `  ${provider}: [],`;
    }
    return `  ${provider}: [\n${modelLines.join("\n")}\n  ],`;
  });
  return `// AUTO-GENERATED by packages/scripts/src/model-catalog-capabilities-gen.ts.
// Do not edit by hand: regenerate with
// \`bun --filter @stll/ai-catalog gen:capabilities\`.
//
// Sources: models.dev per-model \`reasoning_options\`, \`temperature\`,
// \`modalities.input\`, \`limit.output\`, and release dates (first-party,
// openrouter, and amazon-bedrock catalogs);
// OpenRouter's public per-model \`default_effort\`; plus reviewed provider
// policies and dated capability/image-input entries from capabilities-overrides.ts and
// document-input-overrides.ts.
// The nightly \`model-catalog-upstream\` check fails CI on unsafe drift.
import type {
  BYOKModelIdByProvider,
  BYOKProvider,
  OfferedBYOKModelId,
  ImageInputCapability,
  ReasoningEffort,
  TemperaturePolicy,
} from "./index";

/**
 * Offered models whose provider API accepts PDF/file content. Generated from
 * live input-modality metadata plus reviewed source corrections.
 */
export const MODEL_DOCUMENT_INPUT_OPTIONS = {
${documentInputProviderLines.join("\n")}
} as const satisfies {
  [TProvider in BYOKProvider]: readonly BYOKModelIdByProvider[TProvider][];
};

/** Every offered provider/model pair has explicit image-input evidence. */
export const MODEL_IMAGE_INPUT_CAPABILITIES = {
${imageInputProviderLines.join("\n")}
} as const satisfies {
  [TProvider in BYOKProvider]: Record<BYOKModelIdByProvider[TProvider], ImageInputCapability>;
};

/**
 * Reasoning-effort values each offered model accepts, \`null\` when the
 * model exposes no effort-style reasoning control. A missing \`"none"\`
 * means the model's reasoning cannot be disabled; consumers must go
 * through \`resolveReasoningEffort\`.
 */
export const MODEL_REASONING_EFFORTS = {
${effortLines.join("\n")}
} as const satisfies Record<
  OfferedBYOKModelId,
  readonly ReasoningEffort[] | null
>;

/**
 * Concrete provider-default effort where the upstream catalogue publishes
 * one. OpenRouter is the source today; null means the provider does not expose
 * a truthful named default, so clients must retain a separate Default choice.
 */
export const MODEL_DEFAULT_REASONING_EFFORTS = {
${defaultEffortLines.join("\n")}
} as const satisfies Record<
  OfferedBYOKModelId,
  ReasoningEffort | null
>;

/**
 * Whether stella should emit a \`temperature\` sampling override.
 * \`"omit"\` covers rejected, deprecated, and accepted-but-ignored
 * parameters. Consumers must go through \`shouldEmitTemperature\`.
 */
export const MODEL_TEMPERATURE_POLICIES = {
${temperaturePolicyLines.join("\n")}
} as const satisfies Record<OfferedBYOKModelId, TemperaturePolicy>;

/**
 * The most output tokens one response of each offered model may carry
 * (models.dev \`limit.output\`). Consumers must go through
 * \`getOutputTokenLimit\`.
 */
export const MODEL_OUTPUT_TOKEN_LIMITS = {
${outputTokenLines.join("\n")}
} as const satisfies Record<OfferedBYOKModelId, number>;

/**
 * The day each offered model was released (models.dev \`release_date\`), or
 * null when no exact day is published. Consumers must go through
 * \`getModelReleaseDate\`.
 */
export const MODEL_RELEASE_DATES = {
${releaseDateLines.join("\n")}
} as const satisfies Record<OfferedBYOKModelId, string | null>;
`;
};

export const parseModelsDevCapabilities = (
  body: unknown,
): ReadonlyMap<string, UpstreamCapabilities> => {
  const upstream = new Map<string, UpstreamCapabilities>();
  if (typeof body !== "object" || body === null) {
    return upstream;
  }
  const wanted = Object.values(MODELS_DEV_KEY_BY_PROVIDER);
  for (const [providerKey, providerVal] of Object.entries(body)) {
    if (!wanted.some((provider) => provider === providerKey)) {
      continue;
    }
    if (
      typeof providerVal !== "object" ||
      providerVal === null ||
      !("models" in providerVal) ||
      typeof providerVal.models !== "object" ||
      providerVal.models === null
    ) {
      continue;
    }
    for (const [modelId, modelVal] of Object.entries(providerVal.models)) {
      const parsed = parseUpstreamCapabilities(modelVal);
      if (parsed !== null) {
        upstream.set(`${providerKey}:${modelId}`, parsed);
      }
    }
  }
  return upstream;
};

class UnsupportedCapabilityRefreshError extends TaggedError(
  "UnsupportedCapabilityRefreshError",
)<{
  message: string;
}> {}

const main = async (): Promise<void> => {
  if (Bun.argv.includes("--refresh")) {
    console.error(
      new UnsupportedCapabilityRefreshError({
        message:
          "Capability refresh requires `bun --filter @stll/ai-catalog gen:rates --refresh` followed by `bun --filter @stll/ai-catalog gen:capabilities --from-snapshot`.",
      }),
    );
    process.exitCode = 1;
    return;
  }
  const checkOnly = Bun.argv.includes("--check");
  const { modelsDev, openRouter } = await loadModelCatalogSnapshot();
  const upstream = parseModelsDevCapabilities(modelsDev);
  const openRouterDefaults = parseOpenRouterReasoningDefaults(openRouter);
  const rows = buildCapabilityRows({ openRouterDefaults, upstream });
  const rendered = renderCapabilitiesModule(rows);
  // A missing generated file is the "stale" answer this check is asking for,
  // so it is tested for rather than caught: a blanket catch would report a
  // permissions or I/O failure as staleness and send the reader to regenerate
  // a file they cannot read.
  const outputFile = Bun.file(OUTPUT_PATH);
  const existing = (await outputFile.exists()) ? await outputFile.text() : null;
  if (checkOnly) {
    if (existing === rendered) {
      console.log("capabilities.gen.ts is current.");
      return;
    }
    console.error(
      "capabilities.gen.ts is stale; regenerate with " +
        "`bun --filter @stll/ai-catalog gen:capabilities --from-snapshot`.",
    );
    process.exit(1);
  }
  if (existing === rendered) {
    console.log("capabilities.gen.ts unchanged.");
    return;
  }
  await Bun.write(OUTPUT_PATH, rendered);
  console.log(`Wrote ${OUTPUT_PATH} (${rows.length} models).`);
};

if (import.meta.main) {
  assertOfflineCheckPreload();

  await main();
}
