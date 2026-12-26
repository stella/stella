import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import { OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS } from "@stll/ai-catalog";
import {
  OPENAI_COMPATIBLE_REPLY_STARTS,
  OPENAI_COMPATIBLE_TOOL_CALLING,
} from "@stll/ai-catalog/deployment-capabilities";
import type {
  OpenAICompatibleReplyStart,
  OpenAICompatibleToolCalling,
} from "@stll/ai-catalog/deployment-capabilities";
import { Button } from "@stll/ui/button";
import { Field, FieldDescription, FieldLabel } from "@stll/ui/field";
import { AlertTriangleIcon, PlusIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { NumberInput } from "@stll/ui/number-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  asksForKey,
  contextWindowIssue,
  needsKeyRetyped,
  openAICompatibleModelIdIssue,
  removesStoredKey,
  withoutKey,
} from "@/components/ai-config-role-models.logic";
import type {
  OpenAICompatibleModelDraft,
  OpenAICompatibleModelIdIssue,
  OpenAICompatibleProviderDraft,
} from "@/components/ai-config-role-models.logic";
import { useFormatter } from "@/i18n/formatting-context";

type OpenAICompatibleFieldsProps = {
  draft: OpenAICompatibleProviderDraft;
  disabled: boolean;
  onChange: (draft: OpenAICompatibleProviderDraft) => void;
};

/**
 * An OpenAI-compatible server row's own settings: its base URL and the models
 * the organization runs on it, each with what the admin declares about it.
 * They stay editable beside a saved key, so the server is reconfigured
 * without entering the key again.
 */
export const OpenAICompatibleFields = ({
  draft,
  disabled,
  onChange,
}: OpenAICompatibleFieldsProps) => {
  const t = useTranslations("organization.aiConfig");
  const common = useTranslations("common");
  return (
    <div className="grid gap-3">
      {draft.savedModels === "needs-validation" && (
        <p
          className="text-warning-foreground flex items-start gap-2 text-sm"
          role="status"
        >
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0"
          />
          <span className="min-w-0 flex-1">
            {t("openAICompatible.needsValidation")}
          </span>
        </p>
      )}
      <KeyNote draft={draft} disabled={disabled} onChange={onChange} />
      <Field className="min-w-0">
        <FieldLabel>{t("baseUrl")}</FieldLabel>
        <Input
          dir="ltr"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={draft.endpoint.trim().length === 0}
          placeholder={BASE_URL_PLACEHOLDER}
          value={draft.endpoint}
          onChange={(event) =>
            onChange({ ...draft, endpoint: event.target.value })
          }
        />
        <FieldDescription>
          {t("openAICompatible.endpointHint")}
        </FieldDescription>
      </Field>
      <OpenAICompatibleModels
        models={draft.models}
        disabled={disabled}
        disabledReason={common("saving")}
        onChange={(models) => onChange({ ...draft, models })}
      />
    </div>
  );
};

/** The shape of an OpenAI-compatible API root: the `/v1` path ends it. */
const BASE_URL_PLACEHOLDER = "https://models.example.com/v1";

const TOOL_CALLING_LABEL_KEY = {
  supported: "openAICompatible.toolCalling.supported",
  unsupported: "openAICompatible.toolCalling.unsupported",
} as const satisfies Record<OpenAICompatibleToolCalling, string>;

const REPLY_START_LABEL_KEY = {
  answer: "openAICompatible.replyStart.answer",
  reasoning: "openAICompatible.replyStart.reasoning",
} as const satisfies Record<OpenAICompatibleReplyStart, string>;

const MODEL_ID_ISSUE_KEY = {
  invalid: "openAICompatible.modelInvalid",
  duplicate: "openAICompatible.modelDuplicate",
  limit: "openAICompatible.modelLimit",
} as const satisfies Record<OpenAICompatibleModelIdIssue, string>;

const isToolCalling = (value: unknown): value is OpenAICompatibleToolCalling =>
  OPENAI_COMPATIBLE_TOOL_CALLING.some((option) => option === value);

const isReplyStart = (value: unknown): value is OpenAICompatibleReplyStart =>
  OPENAI_COMPATIBLE_REPLY_STARTS.some((option) => option === value);

/**
 * What the key field does for this server: it is optional, an empty one
 * removes the key saved before, and one that waits for the key of a new
 * address can be told that the server takes none.
 */
const KeyNote = ({
  draft,
  disabled,
  onChange,
}: OpenAICompatibleFieldsProps) => {
  const t = useTranslations("organization.aiConfig");
  const common = useTranslations("common");
  const noteId = useId();
  if (removesStoredKey(draft)) {
    return (
      <p className="text-muted-foreground text-xs" role="note">
        {t("openAICompatible.keyRemovedOnSave")}
      </p>
    );
  }
  if (!asksForKey(draft)) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p id={noteId} className="text-muted-foreground text-xs">
        {t("openAICompatible.keyOptional")}
      </p>
      {needsKeyRetyped(draft) && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-describedby={noteId}
          disabled={disabled}
          disabledReason={common("saving")}
          onClick={() => onChange(withoutKey(draft))}
        >
          {common("remove")}
        </Button>
      )}
    </div>
  );
};

type OpenAICompatibleModelsProps = {
  models: readonly OpenAICompatibleModelDraft[];
  disabled: boolean;
  disabledReason: string;
  onChange: (models: readonly OpenAICompatibleModelDraft[]) => void;
};

/**
 * The listed models, each with its declarations and removable, and a field
 * to add one by the id the server serves it under.
 */
const OpenAICompatibleModels = ({
  models,
  disabled,
  disabledReason,
  onChange,
}: OpenAICompatibleModelsProps) => {
  const t = useTranslations("organization.aiConfig");
  const [id, setId] = useState("");
  const [attempt, setAttempt] = useState<"idle" | "rejected">("idle");
  const issueId = useId();
  const trimmed = id.trim();
  const issue = openAICompatibleModelIdIssue({ id: trimmed, models });
  const full = issue === "limit";
  // A half-typed id is not an error until the admin tries to add it.
  const shownIssue =
    full || (attempt === "rejected" && trimmed.length > 0) ? issue : null;
  const add = () => {
    if (issue !== null) {
      setAttempt("rejected");
      return;
    }
    onChange([
      ...models,
      {
        id: trimmed,
        toolCalling: "supported",
        replyStart: "answer",
        contextWindowTokens: null,
      },
    ]);
    setId("");
    setAttempt("idle");
  };
  const update = (next: OpenAICompatibleModelDraft) =>
    onChange(
      models.map((candidate) => (candidate.id === next.id ? next : candidate)),
    );
  return (
    <Field className="min-w-0">
      <FieldLabel>{t("openAICompatible.models")}</FieldLabel>
      <FieldDescription>{t("openAICompatible.modelsHint")}</FieldDescription>
      {models.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {t("openAICompatible.noModels")}
        </p>
      ) : (
        <ul className="grid gap-2">
          {models.map((model) => (
            <OpenAICompatibleModelRow
              key={model.id}
              model={model}
              disabled={disabled}
              disabledReason={disabledReason}
              onChange={update}
              onRemove={() =>
                onChange(
                  models.filter((candidate) => candidate.id !== model.id),
                )
              }
            />
          ))}
        </ul>
      )}
      {models.length > 0 && (
        <p className="text-muted-foreground text-xs">
          {t("openAICompatible.replyStartHint")}
        </p>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Input
          className="min-w-36 flex-1"
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          aria-label={t("openAICompatible.modelIdPlaceholder")}
          placeholder={t("openAICompatible.modelIdPlaceholder")}
          aria-invalid={shownIssue !== null}
          aria-describedby={shownIssue === null ? undefined : issueId}
          disabled={disabled || full}
          value={id}
          onChange={(event) => {
            setId(event.target.value);
            setAttempt("idle");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              // The settings form must not submit while a model is added.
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
          disabledReason={
            disabled
              ? disabledReason
              : t(
                  full
                    ? "openAICompatible.modelLimit"
                    : "openAICompatible.modelIdPlaceholder",
                )
          }
          onClick={add}
        >
          <PlusIcon />
          {t("openAICompatible.addModel")}
        </Button>
      </div>
      {shownIssue !== null && (
        <p
          id={issueId}
          className="text-destructive-foreground text-xs"
          role="alert"
        >
          {t(MODEL_ID_ISSUE_KEY[shownIssue], { model: trimmed })}
        </p>
      )}
    </Field>
  );
};

type OpenAICompatibleModelRowProps = {
  model: OpenAICompatibleModelDraft;
  disabled: boolean;
  disabledReason: string;
  onChange: (model: OpenAICompatibleModelDraft) => void;
  onRemove: () => void;
};

/**
 * One listed model: its id, whether it calls tools, where its reply starts,
 * and its context window, which must be entered before the row saves.
 */
const OpenAICompatibleModelRow = ({
  model,
  disabled,
  disabledReason,
  onChange,
  onRemove,
}: OpenAICompatibleModelRowProps) => {
  const t = useTranslations("organization.aiConfig");
  const common = useTranslations("common");
  const format = useFormatter();
  const issueId = useId();
  const contextIssue = contextWindowIssue(model.contextWindowTokens);
  return (
    <li className="grid min-w-0 gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <TruncatedText className="min-w-24 flex-1 font-mono text-sm">
          <bdi>{model.id}</bdi>
        </TruncatedText>
        {/* Each declaration is its own field, named by its own label rather
            than by the models field around it. */}
        <Field className="shrink-0">
          <Select
            disabled={disabled}
            value={model.toolCalling}
            onValueChange={(next) => {
              if (isToolCalling(next)) {
                onChange({ ...model, toolCalling: next });
              }
            }}
          >
            <SelectTrigger
              aria-label={t("openAICompatible.toolCallingFor", {
                model: model.id,
              })}
              className="w-40"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {OPENAI_COMPATIBLE_TOOL_CALLING.map((option) => (
                <SelectItem key={option} value={option}>
                  {t(TOOL_CALLING_LABEL_KEY[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
        <Field className="shrink-0">
          <Select
            disabled={disabled}
            value={model.replyStart}
            onValueChange={(next) => {
              if (isReplyStart(next)) {
                onChange({ ...model, replyStart: next });
              }
            }}
          >
            <SelectTrigger
              aria-label={t("openAICompatible.replyStartFor", {
                model: model.id,
              })}
              className="w-44"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {OPENAI_COMPATIBLE_REPLY_STARTS.map((option) => (
                <SelectItem key={option} value={option}>
                  {t(REPLY_START_LABEL_KEY[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
        <Field className="shrink-0">
          <NumberInput
            className="w-32"
            disabled={disabled}
            min={OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.min}
            max={OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.max}
            step={1024}
            format={CONTEXT_WINDOW_FORMAT}
            value={model.contextWindowTokens}
            onValueChange={(value) =>
              onChange({
                ...model,
                contextWindowTokens: value === null ? null : Math.trunc(value),
              })
            }
            inputProps={{
              "aria-label": t("openAICompatible.contextWindowFor", {
                model: model.id,
              }),
              "aria-invalid": contextIssue !== null,
              "aria-describedby": contextIssue === null ? undefined : issueId,
            }}
          />
        </Field>
        <Button
          type="button"
          size="icon-2xs"
          variant="muted-destructive"
          aria-label={common("removeNamed", { name: model.id })}
          tooltip={common("removeNamed", { name: model.id })}
          disabled={disabled}
          disabledReason={disabledReason}
          onClick={onRemove}
        >
          <XIcon />
        </Button>
      </div>
      {contextIssue !== null && (
        <p id={issueId} className="text-destructive-foreground text-xs">
          {t("openAICompatible.contextWindowInvalid", {
            model: model.id,
            min: format.number(OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.min),
            max: format.number(OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.max),
          })}
        </p>
      )}
    </li>
  );
};

/** A context window is a whole number of tokens. */
const CONTEXT_WINDOW_FORMAT = { maximumFractionDigits: 0 } as const;
