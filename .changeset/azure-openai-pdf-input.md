---
"@stll/ai-catalog": minor
---

Azure OpenAI deployments can serve the PDF role when their catalog model supports PDF input. Unknown models remain ineligible.

The `pdf-input` status in `AZURE_FOUNDRY_FAMILIES.openai.capabilities` changes from `unsupported` to `per-model`. Use `resolveAzureFoundryCapability(model, "pdf-input")` to check a deployment.
