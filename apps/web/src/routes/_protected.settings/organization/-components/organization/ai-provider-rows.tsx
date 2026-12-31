import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ListItem } from "@stll/ui/list";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import {
  asksForKey,
  canKeepSavedKey,
  createProviderCredentialDraft,
  getAvailableProviderKeys,
  hasProviderCredentialChanges,
  isStoredProviderDraft,
  needsKeyRetyped,
  withSavedKey,
} from "@/components/ai-config-role-models.logic";
import type {
  ProviderCredentialDraft,
  RoleModelSelections,
  RoleValue,
} from "@/components/ai-config-role-models.logic";
import { OpenAICompatibleFields } from "@/components/ai-provider-openai-compatible-fields";
import { keyRefusalId } from "@/components/ai-provider-refusal.logic";
import type { ProviderRefusal } from "@/components/ai-provider-refusal.logic";
import {
  isProviderValue,
  ORGANIZATION_PROVIDER_KEYS,
} from "@/components/ai-providers.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";
import { SecretInput } from "@/components/secret-input";
import { useProviderLabel } from "@/components/use-provider-label";
import { useFormatter } from "@/i18n/formatting-context";
import { providerSetupGuidance } from "@/lib/errors/provider-setup-guidance";

import { providerModes } from "./ai-config-form.logic";
import type { ProviderKeyNeed } from "./ai-config-form.logic";
import { AzureFoundryFields } from "./ai-provider-azure-fields";
import {
  AI_PROVIDER_KEY_CLASS,
  AI_PROVIDER_NAME_CLASS,
  AI_PROVIDER_ROW_LINE_CLASS,
  AIProviderRowsFrame,
  ProviderKeyNeedPending,
} from "./ai-provider-rows.pending";
import {
  ProviderChoices,
  ProviderMark,
  ProviderSource,
} from "./ai-provider-source";

export const AIProviderRows = ({
  children,
  providers,
  disabled,
  keyNeed,
  roleSelections,
  onChange,
  onRemove,
  storedProviders = EMPTY_PROVIDERS,
  formId,
  refusals = NO_REFUSALS,
}: AIProviderRowsProps) => {
  const focusProvider = useRef<ProviderValue | null>(null);
  return (
    <AIProviderRowsFrame
      description={
        keyNeed === "reading" ? <ProviderKeyNeedPending /> : undefined
      }
    >
      <ProviderSource need={keyNeed} empty={providers.length === 0} />
      {providers.map((draft) => (
        <AIProviderRow
          key={draft.provider}
          draft={draft}
          keyFieldRef={(input) => {
            if (input && focusProvider.current === draft.provider) {
              focusProvider.current = null;
              input.focus();
            }
          }}
          disabled={disabled}
          modes={
            roleSelections === null
              ? null
              : providerModes(roleSelections, draft.provider)
          }
          refusal={refusals.find(({ provider }) => provider === draft.provider)}
          refusalId={keyRefusalId({
            formId,
            provider: draft.provider,
            refusals,
          })}
          removalImpact={
            // Counted among the rows left, so one removed before the save no
            // longer hides that the next is the last.
            providers.filter(isStoredProviderDraft).length === 1
              ? "configuration"
              : "provider"
          }
          dirty={hasProviderCredentialChanges({
            draft,
            stored: storedProviders.find(
              (saved) => saved.provider === draft.provider,
            ),
          })}
          options={getAvailableProviderKeys({
            currentProvider: draft.provider,
            offered: ORGANIZATION_PROVIDER_KEYS,
            providers,
          })}
          onChange={(next) =>
            onChange(
              providers.map((candidate) =>
                candidate.provider === draft.provider ? next : candidate,
              ),
            )
          }
          onCancelReplace={() => {
            const stored = storedProviders.find(
              (saved) => saved.provider === draft.provider,
            );
            onChange(
              providers.map((candidate) =>
                candidate.provider === draft.provider
                  ? withStoredKey(candidate, stored)
                  : candidate,
              ),
            );
          }}
          onRemove={onRemove}
        />
      ))}
      <ProviderChoices
        need={keyNeed}
        empty={providers.length === 0}
        disabled={disabled}
        available={getAvailableProviderKeys({
          offered: ORGANIZATION_PROVIDER_KEYS,
          providers,
        })}
        onChoose={(provider) => {
          focusProvider.current = provider;
          onChange([...providers, createProviderCredentialDraft(provider)]);
        }}
      />
      {children}
    </AIProviderRowsFrame>
  );
};

const EMPTY_PROVIDERS = [] as const;
const NO_REFUSALS = [] as const;

/** The row back on its saved key, with its other unsaved edits kept. The
 *  workspace is entered with the key only, so it goes back too. */
const withStoredKey = (
  draft: ProviderCredentialDraft,
  stored: ProviderCredentialDraft | undefined,
): ProviderCredentialDraft =>
  draft.provider === "anthropic"
    ? {
        ...withSavedKey(draft),
        anthropicWorkspaceId:
          stored?.provider === "anthropic"
            ? stored.anthropicWorkspaceId
            : undefined,
      }
    : withSavedKey(draft);

/** Which modes a saved key serves, so each key's purpose is visible. */
const ProviderModes = ({ modes }: { modes: readonly RoleValue[] }) => {
  const t = useTranslations("organization.aiConfig");
  const format = useFormatter();
  return (
    <p className="text-muted-foreground text-xs">
      {modes.length === 0
        ? t("providerModesNone")
        : t("providerModes", {
            modes: format.list(modes.map((role) => t(`roles.${role}`))),
          })}
    </p>
  );
};

const KEY_FORMATS = {
  google: /^AIza[A-Za-z0-9_-]{35}$/u,
  anthropic: /^sk-ant-(?:api\d+|usr)-[A-Za-z0-9_-]+$/u,
  openai: /^sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}$/u,
  openrouter: /^sk-or-v1-[A-Za-z0-9_-]{20,}$/u,
  mistral: /^[A-Za-z0-9]{32}$/u,
  bedrock: /^(?:ABSK|bedrock-api-key-)[A-Za-z0-9+/=_-]+$/u,
  azure_foundry: /^[A-Za-z0-9]{32,}$/u,
  // An organization's own server sets its key format: any token.
  openai_compatible: /^\S+$/u,
} as const satisfies Record<ProviderValue, RegExp>;

type AIProviderRowsProps = {
  /** What belongs to every provider, as the surface's last rows: the
   *  Advanced fold and what a save reported. */
  children?: ReactNode;
  providers: ProviderCredentialDraft[];
  storedProviders?: readonly ProviderCredentialDraft[];
  disabled: boolean;
  keyNeed: ProviderKeyNeed;
  /** The effective model per mode; null while that cannot be told. */
  roleSelections: RoleModelSelections | null;
  /** The providers that turned the last save down. */
  refusals?: readonly ProviderRefusal[] | undefined;
  /** The form that shows the refusals under `providerRefusalId`. */
  formId: string;
  onChange: (providers: ProviderCredentialDraft[]) => void;
  onRemove: (provider: ProviderCredentialDraft) => void;
};

type AIProviderRowProps = {
  keyFieldRef: (input: HTMLInputElement | null) => void;
  draft: ProviderCredentialDraft;
  removalImpact: "provider" | "configuration";
  dirty: boolean;
  disabled: boolean;
  modes: readonly RoleValue[] | null;
  options: ProviderValue[];
  refusal: ProviderRefusal | undefined;
  /** The element that says why the provider turned the key down, if it did. */
  refusalId: string | undefined;
  onChange: (draft: ProviderCredentialDraft) => void;
  onCancelReplace: () => void;
  onRemove: AIProviderRowsProps["onRemove"];
};

function AIProviderRow({
  keyFieldRef,
  draft,
  removalImpact,
  dirty,
  disabled,
  modes,
  options,
  refusal,
  refusalId,
  onChange,
  onCancelReplace,
  onRemove,
}: AIProviderRowProps) {
  const t = useTranslations("organization.aiConfig");
  const common = useTranslations("common");
  const providerLabel = useProviderLabel();
  const [removalState, setRemovalState] = useState<"idle" | "confirming">(
    "idle",
  );
  const editable = asksForKey(draft);
  const workspaceDraft = draft.provider === "anthropic" ? draft : null;
  const workspaceNeeded =
    workspaceDraft !== null &&
    (draft.apiKey.startsWith("sk-ant-usr-") ||
      workspaceDraft.anthropicWorkspaceId !== undefined ||
      providerSetupGuidance(refusal?.code ?? undefined)?.field ===
        "anthropicWorkspaceId");
  const remove = () => {
    setRemovalState("idle");
    onRemove(draft);
  };
  return (
    <ListItem className="flex-col items-stretch">
      <div className={AI_PROVIDER_ROW_LINE_CLASS}>
        <ProviderMark provider={draft.provider} />
        {editable ? (
          <>
            <Select
              value={draft.provider}
              disabled={disabled || isStoredProviderDraft(draft)}
              onValueChange={(value) => {
                if (isProviderValue(value)) {
                  onChange(createProviderCredentialDraft(value));
                }
              }}
            >
              <SelectTrigger aria-label={t("provider")} className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {options.map((provider) => (
                  <SelectItem key={provider} value={provider}>
                    {providerLabel(provider)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <div className="min-w-36 flex-1">
              <SecretInput
                ref={keyFieldRef}
                aria-describedby={refusalId}
                aria-invalid={refusalId !== undefined || needsKeyRetyped(draft)}
                aria-label={t("apiKey")}
                autoComplete="off"
                disabled={disabled}
                disabledReason={common("saving")}
                value={draft.apiKey}
                onChange={(event) =>
                  onChange({
                    ...draft,
                    apiKey: event.target.value,
                    replacingKey: true,
                    keyEntry: undefined,
                  })
                }
              />
            </div>
          </>
        ) : (
          <div className={AI_PROVIDER_NAME_CLASS}>
            <span className="text-sm font-medium">
              {providerLabel(draft.provider)}
            </span>
            {modes !== null && <ProviderModes modes={modes} />}
          </div>
        )}
        <div className={AI_PROVIDER_KEY_CLASS}>
          {!editable && (
            <>
              <bdi className="text-muted-foreground font-mono text-xs">
                {draft.apiKeyMasked}
              </bdi>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                disabledReason={common("saving")}
                onClick={() =>
                  onChange({ ...draft, apiKey: "", replacingKey: true })
                }
              >
                {t("replaceKey")}
              </Button>
            </>
          )}
          {canKeepSavedKey(draft) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              disabledReason={common("saving")}
              onClick={onCancelReplace}
            >
              {common("cancel")}
            </Button>
          )}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={t("removeProvider")}
            tooltip={t("removeProvider")}
            disabled={disabled}
            disabledReason={common("saving")}
            onClick={() => {
              if (isStoredProviderDraft(draft)) {
                setRemovalState("confirming");
                return;
              }
              remove();
            }}
          >
            <Trash2Icon />
          </Button>
        </div>
        {editable && workspaceNeeded && (
          <Input
            aria-label={t("anthropicWorkspaceId")}
            placeholder={t("anthropicWorkspaceId")}
            dir="ltr"
            autoComplete="off"
            disabled={disabled}
            value={workspaceDraft.anthropicWorkspaceId ?? ""}
            onChange={(event) =>
              onChange({
                ...workspaceDraft,
                anthropicWorkspaceId: event.target.value,
              })
            }
          />
        )}
      </div>
      {draft.provider === "azure_foundry" && (
        <AzureFoundryFields
          draft={draft}
          disabled={disabled}
          onChange={onChange}
        />
      )}
      {draft.provider === "openai_compatible" && (
        <OpenAICompatibleFields
          draft={draft}
          disabled={disabled}
          onChange={onChange}
        />
      )}
      {editable &&
        draft.apiKey.trim().length > 0 &&
        !KEY_FORMATS[draft.provider].test(draft.apiKey.trim()) && (
          <p className="text-muted-foreground text-xs" role="note">
            {t("keyFormatHint", { provider: providerLabel(draft.provider) })}
          </p>
        )}
      {(editable ||
        draft.provider === "azure_foundry" ||
        draft.provider === "openai_compatible") &&
        dirty && (
          <p className="text-muted-foreground text-xs">
            {common("unsavedChanges")}
          </p>
        )}
      <AlertDialog
        open={removalState === "confirming"}
        onOpenChange={(open) => setRemovalState(open ? "confirming" : "idle")}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("removeProvider")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                removalImpact === "configuration"
                  ? "removeLastProviderConfirm"
                  : "removeProviderConfirm",
                { provider: providerLabel(draft.provider) },
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {common("cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  variant="destructive"
                  disabled={disabled}
                  disabledReason={common("saving")}
                  onClick={remove}
                >
                  {t("removeProvider")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </ListItem>
  );
}
