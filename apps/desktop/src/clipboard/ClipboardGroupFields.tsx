import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { ColorPickerContent } from "@stll/ui/color-picker";
import { DialogFormState } from "@stll/ui/dialog";
import { Field, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";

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
          <ColorPickerContent
            labels={{
              area: t("colorArea"),
              areaValue: ({ brightness, saturation }) =>
                t("colorAreaValue", { brightness, saturation }),
              customHex: t("customHexColor"),
              hue: t("hue"),
              more: t("customColor"),
            }}
            onSelect={(value) => {
              const picked = `#${value.toLowerCase()}`;
              if (!isClipboardGroupColor(picked)) {
                panic(
                  "Color picker returned an invalid clipboard group color.",
                );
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
