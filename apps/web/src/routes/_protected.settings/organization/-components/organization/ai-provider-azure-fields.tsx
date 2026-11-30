import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Field, FieldDescription, FieldLabel } from "@stll/ui/field";
import { AlertTriangleIcon, PlusIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  azureDeploymentNameIssue,
  isAzureApiVersionValid,
} from "@/components/ai-config-role-models.logic";
import type {
  AzureDeploymentNameIssue,
  AzureFoundryProviderDraft,
} from "@/components/ai-config-role-models.logic";

/** The endpoint shape the Azure portal shows for a resource. */
const AZURE_ENDPOINT_PLACEHOLDER =
  "https://<resource>.openai.azure.com/openai/v1";
/** The API version an empty field stands for. */
const AZURE_DEFAULT_API_VERSION = "v1";

const DEPLOYMENT_ISSUE_KEY = {
  invalid: "azure.deploymentInvalid",
  duplicate: "azure.deploymentDuplicate",
  limit: "azure.deploymentLimit",
} as const satisfies Record<AzureDeploymentNameIssue, string>;

type AzureFoundryFieldsProps = {
  draft: AzureFoundryProviderDraft;
  disabled: boolean;
  onChange: (draft: AzureFoundryProviderDraft) => void;
};

/**
 * An Azure AI Foundry row's own settings: the endpoint, an optional API
 * version and the deployments the organization runs. They stay editable
 * beside a saved key, so a configuration saved before deployments were
 * validated is fixed by listing them, without entering the key again.
 */
export const AzureFoundryFields = ({
  draft,
  disabled,
  onChange,
}: AzureFoundryFieldsProps) => {
  const t = useTranslations("organization.aiConfig");
  const common = useTranslations("common");
  const apiVersionValid = isAzureApiVersionValid(draft.apiVersion);
  return (
    <div className="grid gap-3">
      {draft.savedDeployments === "needs-validation" && (
        <p
          className="text-warning-foreground flex items-start gap-2 text-sm"
          role="status"
        >
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0"
          />
          <span className="min-w-0 flex-1">{t("azure.needsValidation")}</span>
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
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
        <Field className="min-w-0">
          <FieldLabel>{t("azure.apiVersion")}</FieldLabel>
          <Input
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={!apiVersionValid}
            placeholder={AZURE_DEFAULT_API_VERSION}
            value={draft.apiVersion}
            onChange={(event) =>
              onChange({ ...draft, apiVersion: event.target.value })
            }
          />
          {!apiVersionValid && (
            <p className="text-destructive-foreground text-xs">
              {t("azure.apiVersionInvalid")}
            </p>
          )}
        </Field>
      </div>
      <AzureDeployments
        deployments={draft.deployments}
        disabled={disabled}
        disabledReason={common("saving")}
        onChange={(deployments) => onChange({ ...draft, deployments })}
      />
      <p className="text-muted-foreground text-xs">{t("azure.scope")}</p>
    </div>
  );
};

type AzureDeploymentsProps = {
  deployments: readonly string[];
  disabled: boolean;
  disabledReason: string;
  onChange: (deployments: readonly string[]) => void;
};

/** The deployment names, each removable, and a field to add one. */
const AzureDeployments = ({
  deployments,
  disabled,
  disabledReason,
  onChange,
}: AzureDeploymentsProps) => {
  const t = useTranslations("organization.aiConfig");
  const [name, setName] = useState("");
  const [attempt, setAttempt] = useState<"idle" | "rejected">("idle");
  const trimmed = name.trim();
  const issue = azureDeploymentNameIssue({ name: trimmed, deployments });
  const full = issue === "limit";
  // A half-typed name is not an error until the admin tries to add it.
  const shownIssue =
    full || (attempt === "rejected" && trimmed.length > 0) ? issue : null;
  const addDisabledReason = () => {
    if (disabled) {
      return disabledReason;
    }
    return full ? t("azure.deploymentLimit") : t("deploymentNamePlaceholder");
  };
  const add = () => {
    if (issue !== null) {
      setAttempt("rejected");
      return;
    }
    onChange([...deployments, trimmed]);
    setName("");
    setAttempt("idle");
  };
  return (
    <Field className="min-w-0">
      <FieldLabel>{t("azure.deployments")}</FieldLabel>
      <FieldDescription>{t("azure.deploymentsHint")}</FieldDescription>
      {deployments.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {t("azure.noDeployments")}
        </p>
      ) : (
        <ul className="grid gap-1">
          {deployments.map((deployment) => (
            <li key={deployment} className="flex min-w-0 items-center gap-2">
              <TruncatedText className="min-w-0 flex-1 font-mono text-sm">
                <bdi>{deployment}</bdi>
              </TruncatedText>
              <Button
                type="button"
                size="icon-2xs"
                variant="muted-destructive"
                aria-label={t("azure.removeDeployment", { deployment })}
                tooltip={t("azure.removeDeployment", { deployment })}
                disabled={disabled}
                disabledReason={disabledReason}
                onClick={() =>
                  onChange(
                    deployments.filter((candidate) => candidate !== deployment),
                  )
                }
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Input
          className="min-w-36 flex-1"
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          aria-label={t("deploymentNamePlaceholder")}
          placeholder={t("deploymentNamePlaceholder")}
          aria-invalid={shownIssue !== null}
          disabled={disabled || full}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setAttempt("idle");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              // The settings form must not submit while a name is added.
              event.preventDefault();
              add();
            }
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled || full || trimmed.length === 0}
          disabledReason={addDisabledReason()}
          onClick={add}
        >
          <PlusIcon />
          {t("azure.addDeployment")}
        </Button>
      </div>
      {shownIssue !== null && (
        <p className="text-destructive-foreground text-xs" role="alert">
          {t(DEPLOYMENT_ISSUE_KEY[shownIssue], { deployment: trimmed })}
        </p>
      )}
    </Field>
  );
};
