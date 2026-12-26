import { useTranslations } from "use-intl";

import { Field, FieldDescription, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";

import type { AzureFoundryProviderDraft } from "@/components/ai-config-role-models.logic";

/** The endpoint shape the Azure portal shows for a Foundry resource. */
const AZURE_ENDPOINT_PLACEHOLDER = "https://<resource>.services.ai.azure.com";

type AzureEndpointFieldProps = {
  draft: AzureFoundryProviderDraft;
  disabled: boolean;
  onChange: (draft: AzureFoundryProviderDraft) => void;
};

/** The address an Azure AI Foundry row's key is sent to. */
export const AzureEndpointField = ({
  draft,
  disabled,
  onChange,
}: AzureEndpointFieldProps) => {
  const t = useTranslations("organization.aiConfig");
  return (
    <Field className="min-w-0">
      <FieldLabel>{t("endpoint")}</FieldLabel>
      <Input
        dir="ltr"
        type="url"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        aria-invalid={draft.endpoint.trim().length === 0}
        placeholder={AZURE_ENDPOINT_PLACEHOLDER}
        value={draft.endpoint}
        onChange={(event) =>
          onChange({ ...draft, endpoint: event.target.value })
        }
      />
      <FieldDescription>{t("azure.endpointHint")}</FieldDescription>
    </Field>
  );
};
