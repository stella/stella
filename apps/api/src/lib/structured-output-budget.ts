import { Result, TaggedError } from "better-result";

import {
  MODEL_CATALOG_PROVIDER_KIND,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type { TanStackAIProvider } from "@stll/ai-catalog";
import { AZURE_FOUNDRY_FAMILIES } from "@stll/ai-catalog/deployment-capabilities";
import type { ModelRuntimeTarget } from "@stll/ai-catalog/deployment-capabilities";

/**
 * What one structured-output request may put on the wire for a provider.
 *
 * Providers compile a strict output schema into a decoding grammar and reject
 * the request outright once that grammar is too large. The rejection is an
 * HTTP 400 from the provider, so it cannot be retried or recovered from: the
 * schema has to be smaller before it is sent.
 */
export type StructuredOutputBudget = {
  maxSchemaBytes: number;
  maxUnionParameters: number;
  /**
   * How the numbers above were established, so a caller (the budget-edge
   * canary probe, a reviewer) can tell a provider-quoted ceiling from a
   * guard against a runaway schema without re-reading these comments.
   */
  basis: "measured" | "documented" | "placeholder";
};

export const STRUCTURED_OUTPUT_BUDGETS = {
  // Measured 2026-09-02 against claude-sonnet-5 through the workflow batch
  // path: a 5726-byte projected schema was accepted, a 6668-byte one was
  // rejected with HTTP 400 "The compiled grammar is too large, which would
  // cause performance issues. Simplify your tool schemas or reduce the number
  // of strict tools." The byte cap sits under the largest accepted size.
  // The union cap is quoted by Anthropic's second rejection: "limit: 16
  // parameters with unions". Sharing sub-schemas through `$defs`/`$ref` does
  // not help; the grammar is compiled from the inlined schema either way.
  anthropic: {
    maxSchemaBytes: 5600,
    maxUnionParameters: 16,
    basis: "measured",
  },
  // Documented: OpenAI's strict structured outputs allow 120 000 total
  // characters across the schema. 100_000 keeps headroom for request framing.
  // The union cap is a placeholder; OpenAI publishes no union-parameter limit.
  openai: {
    maxSchemaBytes: 100_000,
    maxUnionParameters: 1000,
    basis: "documented",
  },
  // Placeholders. No schema-size or union limit is published for these
  // providers, so these values only stop a runaway schema rather than
  // encoding a known ceiling; tighten one from a measurement, not a guess.
  // OpenRouter's applies only to an id whose upstream is unknown:
  // `resolveStructuredOutputBudget` reads the upstream off the id first.
  bedrock: {
    maxSchemaBytes: 100_000,
    maxUnionParameters: 1000,
    basis: "placeholder",
  },
  google: {
    maxSchemaBytes: 100_000,
    maxUnionParameters: 1000,
    basis: "placeholder",
  },
  mistral: {
    maxSchemaBytes: 100_000,
    maxUnionParameters: 1000,
    basis: "placeholder",
  },
  openrouter: {
    maxSchemaBytes: 100_000,
    maxUnionParameters: 1000,
    basis: "placeholder",
  },
} as const satisfies Record<TanStackAIProvider, StructuredOutputBudget>;

/**
 * Which provider a request is addressed to, and which model it names.
 *
 * The model id matters because the addressed provider is not always the one
 * that compiles the grammar: OpenRouter proxies to an upstream named by the
 * id's prefix, so `anthropic/claude-sonnet-5` hits Anthropic's compiler and
 * must be held to Anthropic's budget, not OpenRouter's placeholder.
 */
export type StructuredOutputTarget = ModelRuntimeTarget;

export type ResolvedStructuredOutputBudget = {
  /** The provider whose grammar compiler sees the schema. */
  provider: TanStackAIProvider;
  budget: StructuredOutputBudget;
};

// An aggregator or platform id names its upstream vendor in the id itself,
// separated by "/" on OpenRouter (`anthropic/claude-sonnet-5`) and by "." on
// Bedrock, after an optional region (`us.anthropic.claude-sonnet-4-5-...`).
// Matching against the catalogue's own provider list means a new TanStack
// provider is recognized as an upstream without a second list to update.
const MODEL_ID_VENDOR_SEPARATOR = /[/.]/u;

const upstreamProviderFromModelId = (
  modelId: string,
): TanStackAIProvider | undefined => {
  const segments = new Set(modelId.split(MODEL_ID_VENDOR_SEPARATOR));
  return TANSTACK_AI_PROVIDERS.find((provider) => segments.has(provider));
};

/**
 * Which provider's grammar compiler a request reaches, and the budget it
 * must fit.
 *
 * A first-party provider compiles the schema itself. An aggregator or
 * platform proxies to a vendor named in the model id, so a routed Claude
 * (`anthropic/claude-sonnet-5` on OpenRouter, `us.anthropic.claude-*` on
 * Bedrock) is held to Anthropic's measured budget rather than the proxy's
 * placeholder. An id naming no known vendor keeps the proxy's own budget:
 * nothing better is known about it.
 */
export const resolveStructuredOutputBudget = (
  target: StructuredOutputTarget,
): ResolvedStructuredOutputBudget => {
  const compiler = structuredOutputCompiler(target);
  return { provider: compiler, budget: STRUCTURED_OUTPUT_BUDGETS[compiler] };
};

/**
 * A deployment's ids are the organization's own names and name no upstream:
 * its family's API compiles the schema (`AZURE_FOUNDRY_FAMILIES`).
 */
const structuredOutputCompiler = (
  target: StructuredOutputTarget,
): TanStackAIProvider => {
  if (target.deployment !== undefined) {
    return AZURE_FOUNDRY_FAMILIES[target.deployment.family].catalogProvider;
  }
  const { provider, modelId } = target;
  return MODEL_CATALOG_PROVIDER_KIND[provider] === "first-party"
    ? provider
    : (upstreamProviderFromModelId(modelId) ?? provider);
};

export type StructuredOutputMeasure = {
  bytes: number;
  unionParameters: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Anthropic counts a "parameter with a union type" as any schema node whose
// `type` is an array or that carries `anyOf`. `oneOf` is counted with it:
// the provider-safe projection can emit either, and both compile to a
// branching grammar node.
const isUnionNode = (node: Record<string, unknown>): boolean =>
  Array.isArray(node["type"]) ||
  node["anyOf"] !== undefined ||
  node["oneOf"] !== undefined;

const countUnionParameters = (node: unknown): number => {
  if (Array.isArray(node)) {
    return node.reduce<number>(
      (total, item) => total + countUnionParameters(item),
      0,
    );
  }
  if (!isRecord(node)) {
    return 0;
  }
  return Object.values(node).reduce<number>(
    (total, value) => total + countUnionParameters(value),
    isUnionNode(node) ? 1 : 0,
  );
};

/**
 * Measures a projected JSON schema the way the providers do: the serialized
 * size they compile, and the number of union-typed nodes anywhere in it.
 */
const schemaUtf8Encoder = new TextEncoder();

export const measureStructuredOutputSchema = (
  schema: unknown,
): StructuredOutputMeasure => {
  if (schema === undefined) {
    return { bytes: 0, unionParameters: 0 };
  }
  return {
    // UTF-8 bytes, not string length: the limit is on the wire payload, and a
    // workspace's own option labels go into the schema. One CJK character is
    // a single UTF-16 code unit but three bytes, so measuring `.length` would
    // under-report a non-ASCII workspace's schema and admit a request the
    // provider then rejects.
    bytes: schemaUtf8Encoder.encode(JSON.stringify(schema)).byteLength,
    unionParameters: countUnionParameters(schema),
  };
};

/**
 * `provider` is the one whose budget was applied, which for an OpenRouter
 * request is the upstream that compiles the grammar rather than OpenRouter.
 */
export class StructuredOutputBudgetError extends TaggedError(
  "StructuredOutputBudgetError",
)<{
  message: string;
  provider: TanStackAIProvider;
  measured: StructuredOutputMeasure;
  budget: StructuredOutputBudget;
}> {}

type CheckStructuredOutputBudgetOptions = StructuredOutputTarget & {
  schema: unknown;
};

export const checkStructuredOutputBudget = ({
  schema,
  ...target
}: CheckStructuredOutputBudgetOptions): Result<
  StructuredOutputMeasure,
  StructuredOutputBudgetError
> => {
  const { provider: compiler, budget } = resolveStructuredOutputBudget(target);
  const measured = measureStructuredOutputSchema(schema);

  const violations: string[] = [];
  if (measured.bytes > budget.maxSchemaBytes) {
    violations.push(
      `${measured.bytes} schema bytes over the ${budget.maxSchemaBytes} limit`,
    );
  }
  if (measured.unionParameters > budget.maxUnionParameters) {
    violations.push(
      `${measured.unionParameters} union parameters over the ${budget.maxUnionParameters} limit`,
    );
  }

  if (violations.length === 0) {
    return Result.ok(measured);
  }

  return Result.err(
    new StructuredOutputBudgetError({
      message: `Structured-output schema exceeds the ${compiler} budget: ${violations.join("; ")}`,
      provider: compiler,
      measured,
      budget,
    }),
  );
};

type SplitPropertiesForBudgetOptions<TProperty> = StructuredOutputTarget & {
  /** Projects the JSON schema a request carrying exactly these properties would send. */
  buildSchema: (properties: readonly TProperty[]) => unknown;
  properties: readonly TProperty[];
};

/**
 * Partitions properties, in order, into the largest consecutive groups whose
 * schema still fits the provider budget. A single property that cannot fit
 * alone is an error: no split of the batch would make that request legal.
 *
 * Adding a property never shrinks the schema, so whether a prefix fits is
 * monotone in its length. Each chunk's end is found by doubling the candidate
 * length until one does not fit, then bisecting: a chunk of `k` properties
 * costs O(log k) schema builds instead of one per property, which kept the
 * whole batch quadratic when a generous budget let it all fit in one chunk.
 */
export const splitPropertiesForBudget = <TProperty>({
  buildSchema,
  properties,
  ...target
}: SplitPropertiesForBudgetOptions<TProperty>): Result<
  TProperty[][],
  StructuredOutputBudgetError
> => {
  const check = (start: number, length: number) =>
    checkStructuredOutputBudget({
      ...target,
      schema: buildSchema(properties.slice(start, start + length)),
    });
  const chunks: TProperty[][] = [];
  let start = 0;

  while (start < properties.length) {
    const remaining = properties.length - start;
    const alone = check(start, 1);
    if (Result.isError(alone)) {
      return Result.err(alone.error);
    }
    // `fits` always fits; `refused`, when set, is known not to.
    let fits = 1;
    let refused: number | undefined;
    while (refused === undefined && fits < remaining) {
      const candidate = Math.min(fits * 2, remaining);
      if (Result.isOk(check(start, candidate))) {
        fits = candidate;
      } else {
        refused = candidate;
      }
    }
    while (refused !== undefined && refused - fits > 1) {
      const candidate = Math.floor((fits + refused) / 2);
      if (Result.isOk(check(start, candidate))) {
        fits = candidate;
      } else {
        refused = candidate;
      }
    }
    chunks.push(properties.slice(start, start + fits));
    start += fits;
  }

  return Result.ok(chunks);
};
