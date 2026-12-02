---
"@stll/ai-catalog": minor
---

Add deployment providers, whose model ids are an organization's own deployment names rather than catalog models: `TANSTACK_DEPLOYMENT_AI_PROVIDERS` (Azure AI Foundry), `TanStackDeploymentAIProvider`, `isTanStackDeploymentAIProvider`, and `ORGANIZATION_AI_PROVIDERS` / `OrganizationAIProvider` for every provider an organization can run models on. Azure AI Foundry's task defaults become `organization-deployment` (no catalog default), so `ModelDefaultEntry` gains a member; code that matches it exhaustively has to handle it. `AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN` and `AZURE_FOUNDRY_MAX_DEPLOYMENTS` hold the limits the settings form and the API share.

`AI_PROVIDER_RUNTIME` states how every provider runs (`catalog`, `deployment`, or `without-runtime`), total over `AI_PROVIDERS`; `without-runtime` is legal only for the members of `AI_PROVIDERS_WITHOUT_RUNTIME` (`isAIProviderWithoutRuntime`).

The new `@stll/ai-catalog/deployment-capabilities` entry declares what each Azure AI Foundry model family (`AZURE_FOUNDRY_MODEL_FAMILIES`: `openai`, `anthropic`) runs, total over `RUNTIME_CAPABILITIES`: `AZURE_FOUNDRY_FAMILIES`, `resolveAzureFoundryCapability`, `azureFoundryDeploymentServesRole`, and `azureFoundryCatalogModelId`, which maps the model Azure reported serving a deployment to a catalog id.
