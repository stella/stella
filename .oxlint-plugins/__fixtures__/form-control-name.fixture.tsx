// Passive regression fixture for `form-control-name/form-control-name`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

import { useId } from "react";
import type { ReactNode } from "react";

import { Checkbox } from "@stll/ui/checkbox";
import { Field, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { NumberInput } from "@stll/ui/number-input";
import { Select, SelectTrigger } from "@stll/ui/select";

const t = (key: string) => key;
const id = "name";

// --- Flagged ---
export const Unnamed = () => {
  const unused = useId();
  return (
  <div>
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <Input id={unused} />
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <Label>{t("common.name")}</Label>
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <Input />
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <Input placeholder={t("common.search")} />
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <Input id="untied" />
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <Input id={`row-${unused}`} />
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <NumberInput inputProps={{ autoFocus: true }} />
    {/* oxlint-disable-next-line form-control-name/form-control-name */}
    <Checkbox />
    <Field>
      {/* oxlint-disable-next-line form-control-name/form-control-name */}
      <Input />
    </Field>
  </div>
  );
};

// --- Allowed ---
export const Named = (props: { "aria-label": string }) => (
  <div>
    <Field>
      <FieldLabel>{t("common.name")}</FieldLabel>
      {/* expect-clean: form-control-name/form-control-name */}
      <Input />
    </Field>
    <Label>
      {t("common.name")}
      <Checkbox />
    </Label>
    {/* expect-clean: form-control-name/form-control-name */}
    <Label htmlFor={id}>{t("common.name")}</Label>
    {/* expect-clean: form-control-name/form-control-name */}
    <Input id={id} />
    <Label htmlFor="kind">{t("common.kind")}</Label>
    <Select id="kind">
      <SelectTrigger />
    </Select>
    {/* expect-clean: form-control-name/form-control-name */}
    <Input aria-label={t("common.search")} placeholder={t("common.search")} />
    <NumberInput inputProps={{ "aria-label": t("common.value") }} />
    <Input {...props} />
    <Input type="hidden" />
    <Label>
      <input name="kind" type="radio" />
      {t("common.kind")}
    </Label>
    <label>
      {t("common.name")}
      <Input />
    </label>
    <Label htmlFor={`${id}-date`}>{t("common.date")}</Label>
    <Input id={`${id}-date`} />
    <Label id={id} render={<span />}>
      {t("common.name")}
    </Label>
    <Input aria-labelledby={`${id} unit`} />
    <Label id="unit" render={<span />}>
      {t("common.unit")}
    </Label>
    <Label render={<legend />}>{t("common.kind")}</Label>
    <div aria-labelledby="kinds" role="group">
      <Label id="kinds" render={<span />}>
        {t("common.kind")}
      </Label>
    </div>
  </div>
);
export const NamedByItsCaller = ({ inputId }: { inputId: string }) => (
  <Input id={inputId} />
);
export const Wrapping = ({ children }: { children: ReactNode }) => (
  <Label>
    {t("common.name")}
    {children}
  </Label>
);
