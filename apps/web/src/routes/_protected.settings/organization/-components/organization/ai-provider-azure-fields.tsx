import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import type { AzureFoundryModelFamily } from "@stll/ai-catalog/deployment-capabilities";
import { ClaudeLogoIcon, OpenAILogoIcon } from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";
import { Field, FieldDescription, FieldLabel } from "@stll/ui/field";
import { AlertTriangleIcon, PlusIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  AZURE_DEPLOYMENT_FAMILIES,
  azureDeploymentNameIssue,
} from "@/components/ai-config-role-models.logic";
import type {
  AzureDeploymentDraft,
  AzureDeploymentNameIssue,
  AzureFoundryProviderDraft,
} from "@/components/ai-config-role-models.logic";

/** The endpoint shape the Azure portal shows for a Foundry resource. */
const AZURE_ENDPOINT_PLACEHOLDER = "https://<resource>.services.ai.azure.com";

/** The model families a deployment can serve, by their own brand. */
const FAMILY_BRAND = {
  openai: { label: "OpenAI", Icon: OpenAILogoIcon },
  anthropic: { label: "Claude", Icon: ClaudeLogoIcon },
} as const satisfies Record<
  AzureFoundryModelFamily,
  { label: string; Icon: typeof OpenAILogoIcon }
>;

const isFamily = (value: unknown): value is AzureFoundryModelFamily =>
  AZURE_DEPLOYMENT_FAMILIES.some((family) => family === value);

type FamilySelectProps = {
  value: AzureFoundryModelFamily | null;
  disabled: boolean;
  label: string;
  placeholder: string;
  onChange: (family: AzureFoundryModelFamily) => void;
};

/**
 * Which model family a deployment serves, chosen by the admin. It is its own
 * field, so it is named by `label` rather than by the deployments field
 * around it.
 */
const FamilySelect = ({
  value,
  disabled,
  label,
  placeholder,
  onChange,
}: FamilySelectProps) => (
  <Field className="shrink-0">
    <Select
      disabled={disabled}
      value={value}
      onValueChange={(next) => {
        if (isFamily(next)) {
          onChange(next);
        }
      }}
    >
      <SelectTrigger aria-label={label} className="w-36">
        <SelectValue>
          {(family) =>
            isFamily(family) ? <FamilyLabel family={family} /> : placeholder
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {AZURE_DEPLOYMENT_FAMILIES.map((family) => (
          <SelectItem key={family} value={family}>
            <FamilyLabel family={family} />
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  </Field>
);

const FamilyLabel = ({ family }: { family: AzureFoundryModelFamily }) => {
  const { label, Icon } = FAMILY_BRAND[family];
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Icon aria-hidden="true" className="size-4 shrink-0" />
      <TruncatedText hint={false}>{label}</TruncatedText>
    </span>
  );
};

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
 * An Azure AI Foundry row's own settings: the endpoint and the deployments
 * the organization runs. They stay editable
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
  deployments: readonly AzureDeploymentDraft[];
  disabled: boolean;
  disabledReason: string;
  onChange: (deployments: readonly AzureDeploymentDraft[]) => void;
};

/**
 * The deployments, each with its model family and removable, and fields to
 * add one: its name and the family it serves, which the admin chooses.
 */
const AzureDeployments = ({
  deployments,
  disabled,
  disabledReason,
  onChange,
}: AzureDeploymentsProps) => {
  const t = useTranslations("organization.aiConfig");
  const [name, setName] = useState("");
  const [family, setFamily] = useState<AzureFoundryModelFamily | null>(null);
  const [attempt, setAttempt] = useState<"idle" | "rejected">("idle");
  const issueId = useId();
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
    if (full) {
      return t("azure.deploymentLimit");
    }
    return family === null
      ? t("azure.chooseFamily")
      : t("deploymentNamePlaceholder");
  };
  const add = () => {
    if (issue !== null) {
      setAttempt("rejected");
      return;
    }
    if (family === null) {
      return;
    }
    // A new or re-added deployment's model is known only after validation.
    onChange([...deployments, { name: trimmed, family }]);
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
            <li
              key={deployment.name}
              className="flex min-w-0 items-center gap-2"
            >
              <TruncatedText className="min-w-0 flex-1 font-mono text-sm">
                <bdi>{deployment.name}</bdi>
              </TruncatedText>
              <FamilySelect
                value={deployment.family}
                disabled={disabled}
                label={t("azure.familyFor", { deployment: deployment.name })}
                placeholder={t("azure.family")}
                onChange={(next) =>
                  onChange(
                    deployments.map((candidate) =>
                      candidate.name === deployment.name
                        ? { name: candidate.name, family: next }
                        : candidate,
                    ),
                  )
                }
              />
              <Button
                type="button"
                size="icon-2xs"
                variant="muted-destructive"
                aria-label={t("azure.removeDeployment", {
                  deployment: deployment.name,
                })}
                tooltip={t("azure.removeDeployment", {
                  deployment: deployment.name,
                })}
                disabled={disabled}
                disabledReason={disabledReason}
                onClick={() =>
                  onChange(
                    deployments.filter(
                      (candidate) => candidate.name !== deployment.name,
                    ),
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
          aria-describedby={shownIssue === null ? undefined : issueId}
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
        <FamilySelect
          value={family}
          disabled={disabled || full}
          label={t("azure.family")}
          placeholder={t("azure.family")}
          onChange={setFamily}
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled || full || trimmed.length === 0 || family === null}
          disabledReason={addDisabledReason()}
          onClick={add}
        >
          <PlusIcon />
          {t("azure.addDeployment")}
        </Button>
      </div>
      {shownIssue !== null && (
        <p
          id={issueId}
          className="text-destructive-foreground text-xs"
          role="alert"
        >
          {t(DEPLOYMENT_ISSUE_KEY[shownIssue], { deployment: trimmed })}
        </p>
      )}
    </Field>
  );
};
