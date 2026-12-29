import { useId, useRef, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ColorPickerContent } from "@stll/ui/color-picker";
import { DialogFormState } from "@stll/ui/dialog";
import { useLayoutSyncEffect } from "@stll/ui/effects";
import { Field, FieldLabel } from "@stll/ui/field";
import { TagsIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { cn } from "@stll/ui/utils";

import {
  CLIPBOARD_GROUP_COLOR_PRESETS,
  DEFAULT_CLIPBOARD_GROUP_COLOR,
} from "./clipboard-style";
import { isClipboardGroupColor } from "./clipboard-types";
import type { ClipboardGroup, ClipboardGroupColor } from "./clipboard-types";

const MAX_GROUP_NAME_CHARACTERS = 64;

export type ClipboardGroupDraft = {
  color: ClipboardGroupColor;
  name: string;
};

type ClipboardGroupFieldsProps = ClipboardGroupDraft & {
  autoFocus: boolean;
  onChange: (fields: ClipboardGroupDraft) => void;
};

const GroupColors = ({
  color,
  name,
  onChange,
}: Omit<ClipboardGroupFieldsProps, "autoFocus">) => (
  <ColorPickerContent
    onSelect={(value) => {
      const picked = `#${value.toLowerCase()}`;
      if (!isClipboardGroupColor(picked)) {
        panic("Color picker returned an invalid clipboard group color.");
      }
      onChange({ color: picked, name });
    }}
    presets={CLIPBOARD_GROUP_COLOR_PRESETS.map((preset) => ({
      color: preset,
      label: preset.toUpperCase(),
      value: preset.slice(1).toUpperCase(),
    }))}
    presentation="inline"
    value={color.slice(1).toUpperCase()}
  />
);

/** Name and accent of a group, shared by the timeline dialogs and the editor. */
export const ClipboardGroupFields = ({
  autoFocus,
  color,
  name,
  onChange,
}: ClipboardGroupFieldsProps) => {
  const t = useTranslations("clipboard");
  const [initialDraft] = useState({ color, name });
  return (
    <>
      <DialogFormState
        dirty={color !== initialDraft.color || name !== initialDraft.name}
      />
      <Field>
        {/* The muted caption of the colour legend below, for one look. */}
        <FieldLabel>
          <span className="text-muted-foreground text-sm font-normal">
            {t("groupName")}
          </span>
        </FieldLabel>
        <Input
          autoFocus={autoFocus}
          className="h-11 w-full rounded-2xl text-base sm:text-base **:[input]:h-full **:[input]:px-4"
          onChange={(event) => {
            if (
              Array.from(event.target.value).length > MAX_GROUP_NAME_CHARACTERS
            ) {
              return;
            }
            onChange({ color, name: event.target.value });
          }}
          value={name}
        />
      </Field>
      <fieldset className="mt-4">
        <legend className="text-muted-foreground text-sm">
          {t("groupColor")}
        </legend>
        <div className="mt-2 overflow-visible px-0.5 py-1">
          <GroupColors color={color} name={name} onChange={onChange} />
        </div>
      </fieldset>
    </>
  );
};

/** The accent a new group opens with: the preset after the groups in use. */
export const nextClipboardGroupColor = (
  groups: readonly ClipboardGroup[],
): ClipboardGroupColor =>
  CLIPBOARD_GROUP_COLOR_PRESETS.at(
    groups.length % CLIPBOARD_GROUP_COLOR_PRESETS.length,
  ) ?? DEFAULT_CLIPBOARD_GROUP_COLOR;

/** A name comparison matching the native store's group validation. */
export const groupNameError = (
  groups: readonly ClipboardGroup[],
  name: string,
) => {
  const normalized = name.trim().toLowerCase();
  if (Array.from(name.trim()).length > MAX_GROUP_NAME_CHARACTERS) {
    return "groupNameTooLong";
  }
  return groups.some((group) => group.name.toLowerCase() === normalized)
    ? "groupNameTaken"
    : null;
};

type NewGroupRowProps = ClipboardGroupDraft & {
  groups: readonly ClipboardGroup[];
  onChange: (fields: ClipboardGroupDraft) => void;
  onCancel: () => void;
  onCreate: () => void;
  pending: boolean;
  failed?: boolean;
};

export const NewGroupRow = ({
  name,
  color,
  groups,
  onChange,
  onCancel,
  onCreate,
  pending,
  failed = false,
}: NewGroupRowProps) => {
  const t = useTranslations("clipboard");
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const error = groupNameError(groups, name);
  const message =
    error === null ? null : t(error, { limit: MAX_GROUP_NAME_CHARACTERS });
  useLayoutSyncEffect(() => {
    // A native refusal leaves this row open. Disabling the controls during
    // the request may have moved keyboard focus to the document body.
    if (!pending && document.activeElement === document.body) {
      inputRef.current?.focus();
    }
  }, [pending]);
  const ready = name.trim() !== "" && error === null && !pending;
  const [initialColor] = useState(color);
  return (
    <fieldset
      aria-label={t("createGroup")}
      className="relative flex h-10 min-w-0 shrink-0 items-center gap-4 max-[880px]:gap-2.5 max-[780px]:gap-2 max-[620px]:h-auto max-[620px]:flex-wrap"
      data-clip-group-form=""
      disabled={pending}
    >
      <DialogFormState
        dirty={color !== initialColor || name !== ""}
        submitting={pending}
      />
      <div className="relative flex min-w-28 flex-1 items-center max-[620px]:basis-full ltr:[&_input]:pl-8 rtl:[&_input]:pr-8">
        <TagsIcon
          aria-hidden="true"
          className="text-muted-foreground pointer-events-none absolute start-2.5 z-1 size-4"
        />
        <Input
          aria-describedby={error || failed ? errorId : undefined}
          aria-invalid={error !== null}
          ref={inputRef}
          aria-label={t("groupName")}
          autoFocus
          className="max-[880px]:[&_input]:text-desc h-8.5 w-full rounded-lg [&_input]:px-2"
          onChange={(event) => {
            onChange({ color, name: event.currentTarget.value });
          }}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.nativeEvent.isComposing ||
              event.ctrlKey ||
              event.metaKey
            ) {
              return;
            }
            event.preventDefault();
            if (ready && !event.repeat) {
              onCreate();
            }
          }}
          placeholder={t("newGroupName")}
          value={name}
        />
      </div>
      <fieldset
        aria-label={t("groupColor")}
        className={cn(
          "[&_button:focus-visible]:outline-ring [&_button[aria-pressed=true]]:inset-ring-foreground shrink-0 [&_button]:size-8.5 [&_button]:border-0 [&_button]:shadow-none [&_button]:ring-0 [&_button]:ring-offset-0 max-[880px]:[&_button]:size-7.5 max-[780px]:[&_button]:size-6 max-[680px]:[&_button]:size-5 pointer-coarse:max-[680px]:[&_button]:size-6 [&_button:focus-visible]:outline-2 [&_button:focus-visible]:outline-offset-1 [&_button[aria-pressed=true]]:bg-clip-content [&_button[aria-pressed=true]]:p-0.75 [&_button[aria-pressed=true]]:inset-ring-2 [&_svg]:size-4 [&_svg]:bg-transparent [&_svg]:stroke-3 [&_svg]:p-0 [&_svg]:shadow-none max-[780px]:[&_svg]:size-3.5 max-[680px]:[&_svg]:size-3 [&>[data-slot=color-picker]]:gap-1.75 max-[880px]:[&>[data-slot=color-picker]]:gap-1",
          // The two deep presets need a light tick. On the other seven
          // black gives higher contrast, independent of the window theme.
          color === CLIPBOARD_GROUP_COLOR_PRESETS[3] ||
            color === CLIPBOARD_GROUP_COLOR_PRESETS[5]
            ? "[&_svg]:text-(--color-white)"
            : "[&_svg]:text-(--color-black)",
        )}
      >
        <GroupColors color={color} name={name} onChange={onChange} />
      </fieldset>
      <div className="max-[880px]:[&_button]:text-desc flex shrink-0 items-center gap-2 max-[880px]:gap-1 [&_button]:h-8.5 [&_button]:px-3 max-[880px]:[&_button]:px-2 max-[780px]:[&_button]:px-1.5">
        <Button
          type="button"
          onClick={onCancel}
          variant="ghost"
          disabled={pending}
          disabledReason={t("creatingGroup")}
        >
          {t("cancel")}
        </Button>
        <Button
          type="button"
          onClick={onCreate}
          disabled={!ready}
          disabledReason={
            pending ? t("creatingGroup") : (message ?? t("enterGroupName"))
          }
        >
          {t("createGroupAction")}
        </Button>
      </div>
      <span
        className="text-destructive absolute start-0 top-full text-xs"
        id={errorId}
        role="alert"
      >
        {message ?? (failed ? t("errorUpdateHistory") : null)}
      </span>
    </fieldset>
  );
};
