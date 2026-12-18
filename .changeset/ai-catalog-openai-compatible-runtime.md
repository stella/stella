---
"@stll/ai-catalog": minor
---

`openai_compatible` runs as a deployment provider: an organization's own OpenAI-compatible server, whose models it lists itself. It leaves `AI_PROVIDERS_WITHOUT_RUNTIME`, joins `TANSTACK_DEPLOYMENT_AI_PROVIDERS`, and its task defaults become `organization-deployment`. `OPENAI_COMPATIBLE_MODEL_ID_PATTERN`, `OPENAI_COMPATIBLE_MAX_MODELS` and `OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS` hold the limits the settings form and the API share.

In `@stll/ai-catalog/deployment-capabilities`, `DeploymentModel` is a union discriminated by `provider`: `AzureFoundryDeploymentModel` gains `provider: "azure_foundry"`, and `OpenAICompatibleDeploymentModel` carries the admin's declaration (`OPENAI_COMPATIBLE_TOOL_CALLING`, `OPENAI_COMPATIBLE_REPLY_STARTS`, context window) read against `OPENAI_COMPATIBLE_CAPABILITIES`. `resolveAzureFoundryCapability` becomes `resolveDeploymentCapability` and `azureFoundryDeploymentServesRole` becomes `deploymentServesRole`, both taking any `DeploymentModel`; `deploymentWireProvider` names the provider whose request shape a deployment speaks.
