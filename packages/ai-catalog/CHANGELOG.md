# @stll/ai-catalog

## 0.33.0

### Minor Changes

- [#13815](https://github.com/stella/stella/pull/13815) [`ba7cc9c`](https://github.com/stella/stella/commit/ba7cc9c401cd15fdb37d23d50c493b479067c93c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh generated benchmark ratings.

## 0.32.0

### Minor Changes

- [#12306](https://github.com/stella/stella/pull/12306) [`115807a`](https://github.com/stella/stella/commit/115807a337c03af7ab1158a08b2ac4a06e06fcca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh generated benchmark ratings.

- [#12595](https://github.com/stella/stella/pull/12595) [`d2d61ed`](https://github.com/stella/stella/commit/d2d61ed8fddd783d30adb4323d976f963a921e82) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Refresh upstream model rates and request capabilities.

## 0.31.0

### Minor Changes

- [#12262](https://github.com/stella/stella/pull/12262) [`076afb8`](https://github.com/stella/stella/commit/076afb8e3e8a1e9794cc760f7fb2f0afb4f6e5c8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Make Claude Sonnet 5.6 the default for fast tasks on Anthropic and OpenRouter.

- [#12166](https://github.com/stella/stella/pull/12166) [`474b01e`](https://github.com/stella/stella/commit/474b01e8dd799867159130df20699b2590d204c3) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Offer Claude Opus 5.6 and Claude Sonnet 5.6, make Claude Opus 5.6 the Anthropic default, and use the published cache read price of Claude Sonnet 5.5.

- [#12238](https://github.com/stella/stella/pull/12238) [`e43b8d5`](https://github.com/stella/stella/commit/e43b8d5f4b20419b1158a9e954d037015c9b5d5b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `getAnthropicThinkingSupport` to `@stll/ai-catalog`, which says how a Claude model takes thinking and whether it can be turned off. It replaces `anthropicThinking` on the reasoning capabilities and the removed `ANTHROPIC_ADAPTIVE_THINKING_MODELS` export. The `anthropic-thinking` mode in the model defaults no longer carries a `thinking` value.

- [#12268](https://github.com/stella/stella/pull/12268) [`573b39a`](https://github.com/stella/stella/commit/573b39adc551d873c7d1f1e003736bd165d7b50a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `getModelReleaseDate` to `@stll/ai-catalog`, generated from the provider's published release day. It replaces the hand-written reasons for missing ratings: `MODEL_UNRATED_REASON`, `MODEL_UNRATED_REASONS`, `ModelUnratedReason`, `UnratedOfferedModelId` and `getModelUnratedReason` are removed from `@stll/ai-catalog/benchmarks`.

## 0.30.0

### Minor Changes

- [#11989](https://github.com/stella/stella/pull/11989) [`e99d459`](https://github.com/stella/stella/commit/e99d4593f9c334ef5c14898ab98ae5aba6e37041) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Derive Gemini thinking levels from the supported efforts of the offered Google models, including XHIGH.

- [#12016](https://github.com/stella/stella/pull/12016) [`e3ad295`](https://github.com/stella/stella/commit/e3ad2951d940dd1748154db41c6b4187af426143) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh Text Arena ratings, rank, vote counts and confidence bounds for the published model catalog.

## 0.29.0

### Minor Changes

- [#11944](https://github.com/stella/stella/pull/11944) [`7047de6`](https://github.com/stella/stella/commit/7047de6e58a32461f731aaf2fe6f5b9abd31da7a) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Refresh upstream model rates and request capabilities.

## 0.28.0

### Minor Changes

- [#11665](https://github.com/stella/stella/pull/11665) [`599cbc5`](https://github.com/stella/stella/commit/599cbc5f0be826fe540e2878d84b16c0db2c4d04) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Offer Gemini Helium through Google and OpenRouter. Refresh upstream model rates and request capabilities.

## 0.27.1

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.

## 0.27.0

### Minor Changes

- [#11574](https://github.com/stella/stella/pull/11574) [`27c7b0b`](https://github.com/stella/stella/commit/27c7b0b615b8f0f5be7ff7550a727e91d607faab) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `openai_compatible` runs as a deployment provider: an organization's own OpenAI-compatible server, whose models it lists itself. It leaves `AI_PROVIDERS_WITHOUT_RUNTIME`, joins `TANSTACK_DEPLOYMENT_AI_PROVIDERS`, and its task defaults become `organization-deployment`. `OPENAI_COMPATIBLE_MODEL_ID_PATTERN`, `OPENAI_COMPATIBLE_MAX_MODELS` and `OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS` hold the limits the settings form and the API share.

  In `@stll/ai-catalog/deployment-capabilities`, `DeploymentModel` is a union discriminated by `provider`: `AzureFoundryDeploymentModel` gains `provider: "azure_foundry"`, and `OpenAICompatibleDeploymentModel` carries the admin's declaration (`OPENAI_COMPATIBLE_TOOL_CALLING`, `OPENAI_COMPATIBLE_REPLY_STARTS`, context window) read against `OPENAI_COMPATIBLE_CAPABILITIES`. `resolveAzureFoundryCapability` becomes `resolveDeploymentCapability` and `azureFoundryDeploymentServesRole` becomes `deploymentServesRole`, both taking any `DeploymentModel`; `deploymentWireProvider` names the provider whose request shape a deployment speaks.

## 0.26.0

### Minor Changes

- [#11552](https://github.com/stella/stella/pull/11552) [`9e06b02`](https://github.com/stella/stella/commit/9e06b02a691876feac9ebb16caeaa3f9d0136c15) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer Mistral 5 Flash and Mistral 5 Nano.

## 0.25.0

### Minor Changes

- [#11361](https://github.com/stella/stella/pull/11361) [`48766df`](https://github.com/stella/stella/commit/48766df5e74ca1e37394943c748c0f7dc7953b5a) Thanks [@andreadorizza](https://github.com/andreadorizza)! - Azure OpenAI deployments can serve the PDF role when their catalog model supports PDF input. Unknown models remain ineligible.

  The `pdf-input` status in `AZURE_FOUNDRY_FAMILIES.openai.capabilities` changes from `unsupported` to `per-model`. Use `resolveAzureFoundryCapability(model, "pdf-input")` to check a deployment.

## 0.24.0

### Minor Changes

- [#11154](https://github.com/stella/stella/pull/11154) [`26d87ba`](https://github.com/stella/stella/commit/26d87ba7e858d14a126ea5b63688352ba7b7ae19) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Declare, for every offered model, the mid-conversation channels of OpenAI models, whether Anthropic and OpenRouter models answer tools and a JSON Schema output in one request, and whether an OpenRouter model takes JSON mode only. `getAdapterReasoning` gives the reasoning levels an OpenAI, OpenRouter or Gemini adapter resolves for an offered model, built from its reviewed efforts.

## 0.23.1

### Patch Changes

- [#11124](https://github.com/stella/stella/pull/11124) [`ce1149a`](https://github.com/stella/stella/commit/ce1149ad1124949b0141aae782ca0e084eb3c5ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `valibot` to `1.6.0`, `lucide-react` to `1.89.0` and `use-intl` to `4.16.1`.

## 0.23.0

### Minor Changes

- [#11097](https://github.com/stella/stella/pull/11097) [`a5a080a`](https://github.com/stella/stella/commit/a5a080a0fe1555e12477b0327f56b3e4954c52ff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer and recommend GPT-6.3 Astra through OpenAI and OpenRouter. GPT-6.2 Sol remains recommended and earlier Astra models remain selectable.

## 0.22.0

### Minor Changes

- [#10665](https://github.com/stella/stella/pull/10665) [`3664031`](https://github.com/stella/stella/commit/366403173acb7d3baaaf06b2487f91d222b94ec2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Adds `PROVIDER_SAMPLING_FIELDS`, the sampling fields each provider's endpoint accepts, with `providerAcceptsSamplingField`. The temperature policy and the model defaults ledger now emit `temperature` only for providers that accept it, so direct Anthropic models resolve to `"omit"`.

## 0.21.0

### Minor Changes

- [#10580](https://github.com/stella/stella/pull/10580) [`0a23e5d`](https://github.com/stella/stella/commit/0a23e5d792d3af6087042c7604b9eff6758906ce) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Retire six deprecated models and add `RETIRED_BYOK_MODEL_SUCCESSORS` with `resolveCurrentBYOKModelId`, so a stored choice of a retired model reads as its successor.

## 0.20.0

### Minor Changes

- [#10187](https://github.com/stella/stella/pull/10187) [`bdb54e1`](https://github.com/stella/stella/commit/bdb54e18055919a1bd34d53f1b158bf68f601c8f) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Refresh upstream model rates and request capabilities.

## 0.19.0

### Minor Changes

- [#10145](https://github.com/stella/stella/pull/10145) [`9d59f48`](https://github.com/stella/stella/commit/9d59f4830ec30c7765b10c1624852e3320f4848c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Text Arena source ids follow the leaderboard's `model_name` as published, a display name with an optional parenthesised effort (`Claude Opus 5 (High)`), and the ratings come from the 2026-11-22 leaderboard. `MODEL_BENCHMARK_SOURCES`, `MODEL_BENCHMARK_RATINGS` and `ModelBenchmarkSourceModelId` change their literal ids with it, so code that names a source id has to use the new spelling. A cache price of `0` in `ModelRateAmounts` is a published no-charge price, distinct from an absent one, which falls back to the input rate.

## 0.18.0

### Minor Changes

- [#9825](https://github.com/stella/stella/pull/9825) [`3b3495a`](https://github.com/stella/stella/commit/3b3495a2fadc503db0bfa6e9197aa494ba54fc2b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add deployment providers, whose model ids are an organization's own deployment names rather than catalog models: `TANSTACK_DEPLOYMENT_AI_PROVIDERS` (Azure AI Foundry), `TanStackDeploymentAIProvider`, `isTanStackDeploymentAIProvider`, and `ORGANIZATION_AI_PROVIDERS` / `OrganizationAIProvider` for every provider an organization can run models on. Azure AI Foundry's task defaults become `organization-deployment` (no catalog default), so `ModelDefaultEntry` gains a member; code that matches it exhaustively has to handle it. `AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN` and `AZURE_FOUNDRY_MAX_DEPLOYMENTS` hold the limits the settings form and the API share.

  `AI_PROVIDER_RUNTIME` states how every provider runs (`catalog`, `deployment`, or `without-runtime`), total over `AI_PROVIDERS`; `without-runtime` is legal only for the members of `AI_PROVIDERS_WITHOUT_RUNTIME` (`isAIProviderWithoutRuntime`).

  The new `@stll/ai-catalog/deployment-capabilities` entry declares what each Azure AI Foundry model family (`AZURE_FOUNDRY_MODEL_FAMILIES`: `openai`, `anthropic`) runs, total over `RUNTIME_CAPABILITIES`: `AZURE_FOUNDRY_FAMILIES`, `resolveAzureFoundryCapability`, `azureFoundryDeploymentServesRole`, and `azureFoundryCatalogModelId`, which maps the model Azure reported serving a deployment to a catalog id.

## 0.17.0

### Minor Changes

- [#9029](https://github.com/stella/stella/pull/9029) [`68c1187`](https://github.com/stella/stella/commit/68c118754f48886030189fc90429f3a224f7c499) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a `browse` override group. It has no defaults of its own: `MODEL_OVERRIDE_GROUP_TASK` maps it to `short-text`, and `inheritedOverrideGroup` names the group it follows while unset (`fast`). `ModelOverrideGroup` gains a member, so code that matches it exhaustively has to handle it; `ModelTask` is unchanged.

- [#9036](https://github.com/stella/stella/pull/9036) [`9977457`](https://github.com/stella/stella/commit/99774576b74999d1c440ca26f3345a6975c54dd0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Default to the newest model generations: Gemini 4 Hydrogen for Google chat, fast and PDF tasks, Gemini 4 Neon for Google reasoning, and GPT-6.2 Sol for OpenAI and OpenRouter chat, reasoning and PDF tasks. Gemini 4 Hydrogen replaces Gemini 3.8 Flash in the recommended chat models. The default and recommended model id literal types change with them.

## 0.16.0

### Minor Changes

- [#8903](https://github.com/stella/stella/pull/8903) [`0cf5be6`](https://github.com/stella/stella/commit/0cf5be6003a6796bb5f1dbbe937704027f79897b) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Offer Gemini 4 Neon on the Google and OpenRouter routes with its upstream rates, context window and generated capabilities. The offered model id types and option lists change with it, so code that matches them exhaustively has to handle the new id.

## 0.15.0

### Minor Changes

- [#8829](https://github.com/stella/stella/pull/8829) [`f2d9c52`](https://github.com/stella/stella/commit/f2d9c5236e757123bc254e2783d60414c6b7db91) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer GPT-6.2 Astra and GPT-6.2 Sol. The offered model id types and option lists change with them, so code that matches them exhaustively has to handle the new ids.

## 0.14.0

### Minor Changes

- [#8697](https://github.com/stella/stella/pull/8697) [`3505436`](https://github.com/stella/stella/commit/3505436363a468d70e34faa5d8511a31e6cb80a9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Transcription models name their route (OpenRouter, or straight to ElevenLabs under the provider's model id), add Scribe v3, and `transcriptionEndpointFor` and `defaultTranscriptionModelId` take what the deployment serves.

- [#8679](https://github.com/stella/stella/pull/8679) [`e5dacf4`](https://github.com/stella/stella/commit/e5dacf41a6d171397eb8b81fcd69385d41767005) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Transcription models now list availability on the global endpoint and a provider name, with refreshed prices, US availability and new zero-retention models; `transcriptionEndpointFor` picks the endpoint that serves a model for an organization.

## 0.13.0

### Minor Changes

- [#8463](https://github.com/stella/stella/pull/8463) [`e87f7e2`](https://github.com/stella/stella/commit/e87f7e2f6e0607577e1a07f984151c1787cac989) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Offer Gemini 4 Hydrogen on the Google and OpenRouter routes with its upstream rates, context window and generated capabilities. The offered model id types and option lists change with it, so code that matches them exhaustively has to handle the new id.

### Patch Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build declarations through the native tsrs API supported by tsdown 0.23.7, resolving the compiler from each package.

## 0.12.0

### Minor Changes

- [#8310](https://github.com/stella/stella/pull/8310) [`459ba98`](https://github.com/stella/stella/commit/459ba9864a0928dfd04e21ab77d0a0eca1f21ebf) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Offer Gemini 4 Carbon on the Google and OpenRouter routes with its upstream rates, context window and generated capabilities. The offered model id types and option lists change with it, so code that matches them exhaustively has to handle the new id.

- [#8253](https://github.com/stella/stella/pull/8253) [`91b7234`](https://github.com/stella/stella/commit/91b7234554c474741dc9a2bf5f36a8117bc5c10c) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Offer Claude Fable 5.2 with its upstream rates, 1M context window, and generated capabilities, and supersede Claude Fable 5 and 5.1 with it. The offered model id types and option lists change with it, so code that matches them exhaustively has to handle the new id.

## 0.11.0

### Minor Changes

- [#8036](https://github.com/stella/stella/pull/8036) [`a673b9c`](https://github.com/stella/stella/commit/a673b9ce9ae19be276457c14a29969f176e3daba) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer GPT-6.1 Terra. The offered model id types and option lists change with it, so code that matches them exhaustively has to handle the new id.

## 0.10.1

### Patch Changes

- [#7357](https://github.com/stella/stella/pull/7357) [`14ae497`](https://github.com/stella/stella/commit/14ae497b31a86e96931d734fd3441c4bbe8aac29) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Refresh upstream model rates and request capabilities.

## 0.10.0

### Minor Changes

- Add `defaultTranscriptionModelId`, the cheapest transcription model offered in a region. The `dictation transcribe` capability no longer requires a model: without one the server uses that default for the organization's region.

## 0.9.0

### Minor Changes

- [#7350](https://github.com/stella/stella/pull/7350) [`27375ef`](https://github.com/stella/stella/commit/27375ef28c854e8341c537d18e910ca68b17e883) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add transcription model metadata and a file-input dictation capability description.

## 0.8.2

### Patch Changes

- [#6300](https://github.com/stella/stella/pull/6300) [`17830cc`](https://github.com/stella/stella/commit/17830cc0f3578c1ad26acae77374ef9e959fa77f) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Refresh upstream model rates and request capabilities.

## 0.8.1

### Patch Changes

- [#6141](https://github.com/stella/stella/pull/6141) [`1994418`](https://github.com/stella/stella/commit/19944181a4f1becd3d5266e985d95eb6961ddd2c) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Refresh upstream model rates and request capabilities.

## 0.8.0

### Minor Changes

- [#5588](https://github.com/stella/stella/pull/5588) [`187f232`](https://github.com/stella/stella/commit/187f2321dddcd7776e00b789a84411bd7f319f61) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Replace model roles with separate task and organization override-group types. Resolve defaults and request modes from a total task ledger; use Claude Haiku 5.5 for search expansion, classification, and short text on Anthropic, Bedrock, and OpenRouter.

## 0.7.1

### Patch Changes

- [#5769](https://github.com/stella/stella/pull/5769) [`7d21fdb`](https://github.com/stella/stella/commit/7d21fdb179373956566d4c5f2098a0dfb37af275) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer Gemini 4 Argon on the Google and OpenRouter routes.

## 0.7.0

### Minor Changes

- [#5330](https://github.com/stella/stella/pull/5330) [`65edbfb`](https://github.com/stella/stella/commit/65edbfb9c7100778054b2db7e285385978483564) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Declare reasoning replay formats, request settings, and compatible provenances for every offered and retained model.

- [#5183](https://github.com/stella/stella/pull/5183) [`553416d`](https://github.com/stella/stella/commit/553416dfc37ca3bcb5ba637fe8e78f8c829c470c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the beta OpenAI decision provider to the shared decision-model catalog.

### Patch Changes

- [#5515](https://github.com/stella/stella/pull/5515) [`37ddc2b`](https://github.com/stella/stella/commit/37ddc2b337d710c8611eb70c35f0450a25213adf) Thanks [@stella-provenance-updater](https://github.com/apps/stella-provenance-updater)! - Add Claude Haiku 5.5 routes with model rates and request capabilities.

## 0.6.1

### Patch Changes

- [#5313](https://github.com/stella/stella/pull/5313) [`3e73ddb`](https://github.com/stella/stella/commit/3e73ddbb5df64c5d5edb3466e613eed180642b35) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Regenerate model catalog snapshots from committed upstream inputs during checks.

- [#5297](https://github.com/stella/stella/pull/5297) [`4e74282`](https://github.com/stella/stella/commit/4e74282ce2ffe431108dfa4af8ce52a03db2499d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the model capability snapshot so sampling parameters are omitted for models that reject them.

- [#5281](https://github.com/stella/stella/pull/5281) [`9625362`](https://github.com/stella/stella/commit/962536216f2060e5854a82fcbc4cec1ac5abd7de) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the model rate snapshot current, with reviewed price corrections pinned to the upstream values they replace.

## 0.6.0

### Minor Changes

- [#4935](https://github.com/stella/stella/pull/4935) [`ef2de9c`](https://github.com/stella/stella/commit/ef2de9c14bdc4f7f2fd248a46df18dabac55b73c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `RECOMMENDED_CHAT_MODELS`, the curated list behind the chat model picker's Recommended section, and a `supersededBy` field in model display metadata that names the newer model replacing an older one.

### Patch Changes

- [#5162](https://github.com/stella/stella/pull/5162) [`78d2827`](https://github.com/stella/stella/commit/78d28278c6ab3b03a70afe426893a357a453b724) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer Mistral Large 4 in the model catalog.

## 0.5.0

### Minor Changes

- [#4521](https://github.com/stella/stella/pull/4521) [`ffc2d3c`](https://github.com/stella/stella/commit/ffc2d3cfaed8592c5de1a18fc795129bd931f6b2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/ai-catalog/benchmarks` and `@stll/ai-catalog/benchmark-frontier`: quality ratings and typical call cost per offered model, and the cost and quality frontier over them.

## 0.4.0

### Minor Changes

- [#4464](https://github.com/stella/stella/pull/4464) [`e3a70d4`](https://github.com/stella/stella/commit/e3a70d437b3332129691e62eedd406df59781dfa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add image-input capability metadata and a typed accessor.

## 0.3.2

### Patch Changes

- [#4191](https://github.com/stella/stella/pull/4191) [`1715d35`](https://github.com/stella/stella/commit/1715d356f41f0c1d6e049a1d3ed18a5f5f4811c4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer GPT-6.1 Sol.

## 0.3.1

### Patch Changes

- [#4099](https://github.com/stella/stella/pull/4099) [`3273fa0`](https://github.com/stella/stella/commit/3273fa02b350b9597aeca5c1b32bdb3b702fb16a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer Claude Sonnet 5.5 and refresh Mistral cached-input rates.

## 0.3.0

### Minor Changes

- [#3872](https://github.com/stella/stella/pull/3872) [`e8decd2`](https://github.com/stella/stella/commit/e8decd2bb45f30bbb00f63b5e522f0951f8c5bf6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `MODEL_OUTPUT_TOKEN_LIMITS` and `getOutputTokenLimit`: the most output tokens one response of each offered model may carry. An id the catalog does not list has no limit.

## 0.2.2

### Patch Changes

- [#3839](https://github.com/stella/stella/pull/3839) [`a3543ce`](https://github.com/stella/stella/commit/a3543ce976a3875d8862b5c71d7d100d038c8033) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the rate and the streaming tool-use limit of `us.deepseek.r1-v1:0` for deployment overrides that still select it.

- [#3837](https://github.com/stella/stella/pull/3837) [`e7afff6`](https://github.com/stella/stella/commit/e7afff6e5e5333555f39373b2c392827ae5ceaca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Stop offering `us.deepseek.r1-v1:0` on Bedrock. The model accepts no tool definitions, and every model role sends tools or structured output.

## 0.2.1

### Patch Changes

- [#3704](https://github.com/stella/stella/pull/3704) [`1cbb3a5`](https://github.com/stella/stella/commit/1cbb3a5ac7b738141607b7c86ba021fabc85c184) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer Claude Opus 5.5 on the Anthropic provider and GPT-6 Sol and Luna on OpenAI and OpenRouter, and move the role defaults to the current generation: Claude Opus 5.5, Gemini 3.8 Flash, GPT-6 Sol and Luna on OpenAI and OpenRouter, and the GPT-5.6 family on Azure AI Foundry.

## 0.2.0

### Minor Changes

- [#3692](https://github.com/stella/stella/pull/3692) [`f07798e`](https://github.com/stella/stella/commit/f07798e9ae6c579f027f62258da40555bb479dc8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Declare per-model streaming tool-use support. `MODEL_STREAMING_TOOL_USE` is
  total over the offered catalog and `supportsStreamingToolUse` reads it;
  `us.deepseek.r1-v1:0` on Bedrock is the first model marked unsupported,
  because Converse refuses any streaming request that carries a toolConfig for
  it. Unlisted ids stay tool-capable.

## 0.1.14

### Patch Changes

- [#3475](https://github.com/stella/stella/pull/3475) [`d474798`](https://github.com/stella/stella/commit/d4747984fd140474931208ec01d4503bb1fbab50) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Regenerate `capabilities.gen.ts` so the OpenRouter GPT-5.6 rows follow the
  catalogue's declaration order.

## 0.1.13

### Patch Changes

- [#3440](https://github.com/stella/stella/pull/3440) [`cd1f728`](https://github.com/stella/stella/commit/cd1f728016e051d5743576194533e04bcafbc8f3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose GPT-5.6 Sol through the OpenRouter model catalogue.

## 0.1.12

### Patch Changes

- [#3419](https://github.com/stella/stella/pull/3419) [`0eacb6a`](https://github.com/stella/stella/commit/0eacb6ad99f1874f2e751fdfb686c6d5d3eeb66b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh Amazon Bedrock Claude model rates from models.dev.

## 0.1.11

### Patch Changes

- [#3287](https://github.com/stella/stella/pull/3287) [`3fe20da`](https://github.com/stella/stella/commit/3fe20daae02ae1670694623d86b7ecd9f45cb95d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove retired Mistral model choices and update provider role defaults to models verified by the canary.

## 0.1.10

### Patch Changes

- [#3240](https://github.com/stella/stella/pull/3240) [`6c041a7`](https://github.com/stella/stella/commit/6c041a73574026a3d5b03afb81e96eda7fc0f863) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh Amazon Nova cache-write rates from models.dev.

## 0.1.9

### Patch Changes

- [#3172](https://github.com/stella/stella/pull/3172) [`4498142`](https://github.com/stella/stella/commit/44981429c8a7a8ce7c9d5a94880a7bf1cf740b70) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Source the Bedrock Nova rates and capabilities from their own models.dev records, now that upstream publishes the US inference-profile IDs directly. Rates and capability values are unchanged; Nova Pro and Nova Lite keep document input through a reviewed override, because models.dev lists no PDF modality for them.

## 0.1.8

### Patch Changes

- [#2964](https://github.com/stella/stella/pull/2964) [`1fb4010`](https://github.com/stella/stella/commit/1fb4010246452305e40451d0be55fb47e1bbd955) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer GPT-6 Astra directly from OpenAI and through OpenRouter, with sourced rates, reasoning efforts, and document input.

## 0.1.7

### Patch Changes

- [#2896](https://github.com/stella/stella/pull/2896) [`78ba470`](https://github.com/stella/stella/commit/78ba470fe151fa51d11a1a17ec917c7b190fae50) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Generate model rates from models.dev and meter its current cache-read, cache-write, and context-tier pricing.

## 0.1.6

### Patch Changes

- [#2867](https://github.com/stella/stella/pull/2867) [`5de796a`](https://github.com/stella/stella/commit/5de796a05e94a1575fec5cb9e609652d38ca4fb6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer Gemini 3.8 Flash with its upstream rates, 1M context window, and generated capabilities.

## 0.1.5

### Patch Changes

- [#2775](https://github.com/stella/stella/pull/2775) [`adf4b33`](https://github.com/stella/stella/commit/adf4b33d155ab13aecb35cdf8c8a444850214afb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Offer Claude Fable 5.1 with its upstream rates, 1M context window, and generated capabilities.

## 0.1.4

### Patch Changes

- [#2584](https://github.com/stella/stella/pull/2584) [`c918286`](https://github.com/stella/stella/commit/c9182860575e40ae1ad3b6f81bfc7e85362f8b62) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Default the Mistral chat role to `mistral-medium-latest`; `mistral-large-latest` is gated behind a higher subscription tier.

- [#2568](https://github.com/stella/stella/pull/2568) [`760149f`](https://github.com/stella/stella/commit/760149f073adf3b8e45a9ece4df179d7ef8c7bd2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the GPT-5.6 model family

## 0.1.3

### Patch Changes

- [#2555](https://github.com/stella/stella/pull/2555) [`c25277d`](https://github.com/stella/stella/commit/c25277d7730f0e8e2723ee9637edf0981e85c192) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh generated temperature policies from upstream model metadata.

## 0.1.2

### Patch Changes

- [#2450](https://github.com/stella/stella/pull/2450) [`fe5e771`](https://github.com/stella/stella/commit/fe5e7716a5d322aa23fbc3c8f683ae27a6142f51) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh gpt-5.6 rate schedule to match upstream cost metadata.

## 0.1.1

### Patch Changes

- [#2351](https://github.com/stella/stella/pull/2351) [`cd9f59f`](https://github.com/stella/stella/commit/cd9f59fab6d4630aed50f982826d41a4671eb8ed) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update Gemini 3.6 Flash promotional rates and keep floating Google aliases outside fixed-model metadata.

## 0.1.0

### Minor Changes

- [#2343](https://github.com/stella/stella/pull/2343) [`7434f4c`](https://github.com/stella/stella/commit/7434f4ca59ed432548d1e96d28c8965b6bd2a130) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Publish the provider-neutral model catalogue and placeholder-safe reversible
  anonymization pipeline as supported packages. Add exact sensitive-value inputs
  to the anonymization pipeline so callers can protect identifiers in the same
  redaction allocation as detected entities, and expose placeholder scanning so
  hosts can reject unknown response tokens before restoration.
