---
"@stll/ai-catalog": minor
---

Add deployment providers, whose model ids are an organization's own deployment names rather than catalog models: `TANSTACK_DEPLOYMENT_AI_PROVIDERS` (Azure AI Foundry), `TanStackDeploymentAIProvider`, `isTanStackDeploymentAIProvider`, and `ORGANIZATION_AI_PROVIDERS` / `OrganizationAIProvider` for every provider an organization can run models on. Azure AI Foundry's task defaults become `organization-deployment` (no catalog default) and `unsupported` for PDF, so `ModelDefaultEntry` gains a member; code that matches it exhaustively has to handle it. `AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN`, `AZURE_FOUNDRY_API_VERSION_PATTERN` and `AZURE_FOUNDRY_MAX_DEPLOYMENTS` hold the limits the settings form and the API share. `getModelImageInputCapability` accepts every organization provider and answers `unknown` for a deployment provider.
