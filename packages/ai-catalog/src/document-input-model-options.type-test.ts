import type { AnthropicModelInputModalitiesByName } from "@tanstack/ai-anthropic";
import type { BedrockModelInputModalitiesByName } from "@tanstack/ai-bedrock";
import type { GeminiModelInputModalitiesByName } from "@tanstack/ai-gemini";
import type { MistralModelInputModalitiesByName } from "@tanstack/ai-mistral";
import type { OpenRouterModelInputModalitiesByName } from "@tanstack/ai-openrouter";
import { expectTypeOf } from "bun:test";

import type {
  BYOKModelIdByProvider,
  CHAT_PDF_ATTACHMENT_MODEL_OPTIONS,
} from "./index";

type ModelInputModalitiesByName = Record<string, readonly string[]>;

type ModelWithInputModality<
  TModels extends ModelInputModalitiesByName,
  TModality extends string,
> = Extract<
  {
    [TModel in keyof TModels]: TModality extends TModels[TModel][number]
      ? TModel
      : never;
  }[keyof TModels],
  string
>;

type TanStackDocumentInputModelByProvider = {
  anthropic: ModelWithInputModality<
    AnthropicModelInputModalitiesByName,
    "document"
  >;
  bedrock: ModelWithInputModality<
    BedrockModelInputModalitiesByName,
    "document"
  >;
  google: ModelWithInputModality<GeminiModelInputModalitiesByName, "document">;
  mistral: ModelWithInputModality<
    MistralModelInputModalitiesByName,
    "document"
  >;
  openrouter: ModelWithInputModality<
    OpenRouterModelInputModalitiesByName,
    "document"
  >;
};

type TanStackModelInputModalitiesByProvider = {
  anthropic: AnthropicModelInputModalitiesByName;
  bedrock: BedrockModelInputModalitiesByName;
  google: GeminiModelInputModalitiesByName;
  mistral: MistralModelInputModalitiesByName;
  openrouter: OpenRouterModelInputModalitiesByName;
};

// OpenAI is deliberately outside this adapter-derived proof: its current
// metadata omits document input, while the dated source corrections cover
// Responses API `input_file` support for the offered models.

type AdapterDocumentInputModelOptions =
  typeof CHAT_PDF_ATTACHMENT_MODEL_OPTIONS;

// Unlike `toExtend`, this counts an empty (`never`) provider set as covered.
type Extends<T, U> = [T] extends [U] ? true : false;

// 2026-12-29: `@tanstack/ai-mistral` 1.2.4 lists these two for the first time
// and names only text and image input. Its text adapter maps document parts to
// `document_url` for every model, and Mistral documents `document_url` for any
// chat model. The assertions on this type below fail once the adapter lists
// document input for either model or the catalog stops offering one: remove
// that model here then.
type MistralModelWithUnlistedDocumentInput =
  "mistral-5-flash" | "mistral-5-nano";

type EveryKnownDocumentInputOptionIsSupported = {
  [TProvider in keyof TanStackDocumentInputModelByProvider]: Extends<
    Exclude<
      Extract<
        AdapterDocumentInputModelOptions[TProvider][number],
        keyof TanStackModelInputModalitiesByProvider[TProvider]
      >,
      TProvider extends "mistral"
        ? MistralModelWithUnlistedDocumentInput
        : never
    >,
    TanStackDocumentInputModelByProvider[TProvider]
  >;
}[keyof TanStackDocumentInputModelByProvider];

type EveryOfferedTanStackDocumentModelIsIncluded = {
  [TProvider in keyof TanStackDocumentInputModelByProvider]: Extends<
    Extract<
      BYOKModelIdByProvider[TProvider],
      TanStackDocumentInputModelByProvider[TProvider]
    >,
    AdapterDocumentInputModelOptions[TProvider][number]
  >;
}[keyof TanStackDocumentInputModelByProvider];

expectTypeOf<EveryKnownDocumentInputOptionIsSupported>().toEqualTypeOf<true>();

expectTypeOf<EveryOfferedTanStackDocumentModelIsIncluded>().toEqualTypeOf<true>();

expectTypeOf<
  Extract<
    MistralModelWithUnlistedDocumentInput,
    TanStackDocumentInputModelByProvider["mistral"]
  >
>().toEqualTypeOf<never>();

expectTypeOf<
  Extract<
    AdapterDocumentInputModelOptions["mistral"][number],
    MistralModelWithUnlistedDocumentInput
  >
>().toEqualTypeOf<MistralModelWithUnlistedDocumentInput>();
