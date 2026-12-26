import { useId } from "react";

import { useTranslations } from "use-intl";

import type { DesignOptions } from "@stll/api-contract/document-design";
import { Checkbox } from "@stll/ui/checkbox";
import { Field, FieldLabel } from "@stll/ui/field";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Switch } from "@stll/ui/switch";

import {
  canIncludeContents,
  withDocumentSections,
} from "./document-starter.logic";

type Choice = { id: string; name: string };

export const DesignChoice = ({
  label,
  value,
  items,
  placeholder,
  onChange,
}: {
  label: string;
  value: string | null;
  items: readonly Choice[];
  placeholder?: string;
  onChange: (choice: string) => void;
}) => {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next !== null) {
            onChange(next);
          }
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectPopup>
          {items.map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {item.name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
};

export const DesignCheck = ({
  label,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) => {
  const id = useId();
  return (
    <Field layout="inline" className="min-h-10">
      <Checkbox
        id={id}
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
    </Field>
  );
};

type ControlsProps = {
  configured: boolean;
  letterheads: readonly Choice[];
  styles: readonly Choice[];
  options: DesignOptions;
  change: (next: DesignOptions) => void;
};

export const DocumentDesignControls = ({
  configured,
  letterheads,
  styles,
  options,
  change,
}: ControlsProps) => {
  const t = useTranslations();
  const id = useId();
  const { stationery } = options;
  const showChoice = letterheads.length > 0 || stationery.type === "named";
  const allowsContents = canIncludeContents(options);
  const section = (
    fields: Partial<
      Pick<DesignOptions, "body" | "cover" | "contents" | "annex">
    >,
  ) => change(withDocumentSections({ ...options, ...fields }));
  return (
    <>
      <DesignChoice
        label={t("knowledge.library.kinds.styles.title")}
        value={options.styleSetId ?? "stella"}
        items={[{ id: "stella", name: t("styleSets.stellaStyle") }, ...styles]}
        onChange={(value) =>
          change({ ...options, styleSetId: value === "stella" ? null : value })
        }
      />
      {showChoice && (
        <DesignChoice
          label={t("common.letterhead.name")}
          value={stationery.type === "named" ? stationery.id : stationery.type}
          items={[
            { id: "none", name: t("common.none") },
            ...(configured
              ? [{ id: "organization", name: t("common.letterhead.title") }]
              : []),
            ...letterheads,
          ]}
          onChange={(value) =>
            change({
              ...options,
              stationery:
                value === "organization" || value === "none"
                  ? { type: value }
                  : { type: "named", id: value },
            })
          }
        />
      )}
      {!showChoice && (configured || stationery.type === "organization") && (
        <div className="flex min-h-11 items-center gap-2">
          <Label className="flex-1" htmlFor={id}>
            {t("common.letterhead.use")}
          </Label>
          <Switch
            id={id}
            checked={stationery.type === "organization"}
            onCheckedChange={(checked) =>
              change({
                ...options,
                stationery: checked
                  ? { type: "organization" }
                  : { type: "none" },
              })
            }
          />
        </div>
      )}
      <DesignChoice
        label={t("styleSets.compose.body")}
        value={options.body}
        items={[
          { id: "blank", name: t("styleSets.compose.blank") },
          { id: "outline", name: t("styleSets.compose.outline") },
          { id: "agreement", name: t("styleSets.compose.agreement") },
        ]}
        onChange={(body) => {
          if (body === "blank" || body === "outline" || body === "agreement") {
            section({ body });
          }
        }}
      />
      <div>
        <DesignCheck
          label={t("styleSets.compose.cover")}
          checked={options.cover}
          onChange={(cover) => section({ cover })}
        />
        <DesignCheck
          label={t("styleSets.compose.annex")}
          checked={options.annex}
          onChange={(annex) => section({ annex })}
        />
        <DesignCheck
          label={t("styleSets.compose.contents")}
          checked={options.contents}
          disabled={!allowsContents}
          onChange={(contents) => section({ contents })}
        />
        {!allowsContents && (
          <p className="text-muted-foreground text-xs">
            {t("styleSets.compose.contentsHint")}
          </p>
        )}
      </div>
    </>
  );
};
