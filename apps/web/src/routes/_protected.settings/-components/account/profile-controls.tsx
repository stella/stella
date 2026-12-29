import { useId, useState } from "react";

import { DottedDetail } from "@stll/ui/dotted-detail";
import { Input } from "@stll/ui/input";
import type {
  RowState,
  SelectRowProps,
  TextFieldRowProps,
} from "@stll/ui/rows";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

export const ProfileHint = ({
  title,
  detail,
}: {
  title: string;
  detail: string;
}) => (
  <DottedDetail title={title} detail={detail}>
    {title}
  </DottedDetail>
);

/** A draft wins over a refresh, including a failed save awaiting another Enter. */
export function ProfileTextField({
  controlId,
  title,
  description,
  value,
  maxLength,
  placeholder,
  requiredMessage,
  state,
  onSave,
}: Omit<TextFieldRowProps, "dir">) {
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const busy = state.type === "pending";
  const shown = draft ?? (busy || state.type === "error" ? state.value : value);
  const failure =
    state.type === "error" && draft === undefined ? state.message : undefined;
  const error = invalid ? requiredMessage : failure;
  const status =
    busy || (state.type === "saved" && draft === undefined)
      ? state.label
      : undefined;
  const save = () => {
    if (busy || (draft === undefined && state.type !== "error")) {
      return;
    }
    const next = shown.trim();
    if (requiredMessage && !next) {
      setInvalid(true);
      return;
    }
    setDraft(undefined);
    if (next !== value) {
      onSave(next);
    }
  };
  return (
    <SettingsRow
      control="value"
      title={<ProfileHint title={title} detail={description} />}
      description={status && <span role="status">{status}</span>}
      footer={
        error && (
          <span
            id={`${controlId}-error`}
            role="alert"
            className="text-destructive text-xs"
          >
            {error}
          </span>
        )
      }
    >
      <div className="w-40 sm:w-64">
        <span className="sr-only" id={`${controlId}-description`}>
          {description}
        </span>
        <Input
          id={controlId}
          aria-label={title}
          maxLength={maxLength}
          placeholder={placeholder}
          aria-describedby={`${controlId}-description`}
          aria-invalid={!!error}
          aria-errormessage={error ? `${controlId}-error` : undefined}
          value={shown}
          disabled={busy}
          onChange={(event) => {
            if (state.type === "error") {
              state.onEdit();
            }
            setDraft(event.target.value);
            setInvalid(false);
          }}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
    </SettingsRow>
  );
}

export function ProfileChoice<Value extends string>({
  controlId,
  title,
  value,
  options,
  onChange,
}: Pick<
  SelectRowProps<Value>,
  "controlId" | "title" | "value" | "options" | "onChange"
>) {
  return (
    <SettingsRow control="value" title={title}>
      <Select
        value={value}
        items={options}
        onValueChange={(next) => {
          if (next !== null) {
            onChange(next);
          }
        }}
      >
        <SelectTrigger id={controlId} variant="row" aria-label={title}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
}

export function ProfileToggle({
  title,
  description,
  note,
  state,
  checked,
  onChange,
}: {
  title: string;
  description: string;
  note?: string | undefined;
  state?: RowState | undefined;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const id = useId();
  const reason = state?.type === "disabled" ? state.reason : undefined;
  const message = reason ?? note;
  return (
    <SettingsRow
      title={<ProfileHint title={title} detail={description} />}
      control="end"
      description={message && <span id={`${id}-note`}>{message}</span>}
    >
      <span className="sr-only" id={id}>
        {description}
      </span>
      <Switch
        aria-label={title}
        aria-describedby={message ? `${id} ${id}-note` : id}
        checked={checked}
        disabled={state?.type === "pending" || state?.type === "disabled"}
        disabledReason={reason}
        onCheckedChange={onChange}
      />
    </SettingsRow>
  );
}
